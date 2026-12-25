import {
	closeSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { DoctorError } from '@absolutejs/doctor';
import { isRecord } from './config/guards';
import { locks, stat, treeStamp } from './doctorStage';

type Swap = { live: string; fresh: string; saved: string };
type Entry = Swap & { before: string; after: string };
const sync = (path: string) => {
	if (process.platform === 'win32' && lstatSync(path).isDirectory()) return;
	// Windows flushes only a file opened for writing (EPERM otherwise).
	const handle = openSync(path, process.platform === 'win32' ? 'r+' : 'r');
	try {
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
};
const persist = (dir: string, name: string, value: unknown) => {
	const pending = join(dir, crypto.randomUUID());
	writeFileSync(pending, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
	sync(pending);
	// Claim the next slot without ever overwriting a concurrent writer.
	linkSync(pending, join(dir, name));
	sync(dir);
};
const read = (file: string) => {
	if (!lstatSync(file).isFile())
		throw new DoctorError(`Invalid repair record at ${file}`);

	const result: unknown = JSON.parse(readFileSync(file, 'utf8'));

	return result;
};
const locations = (root: string) => {
	const id = `.absolute-doctor-${Bun.SHA256.hash(root, 'hex')}`;

	return [...new Set([dirname(root), homedir()])]
		.filter((dir) => dir !== root && !dir.startsWith(root + sep))
		.map((dir) => join(dir, id));
};
const find = (root: string) => locations(root).find((path) => stat(path));
const busy = () =>
	new DoctorError('Another Doctor repair is active. Wait for it to finish.');
const create = (root: string, path: string) => {
	const parent = dirname(path);
	let temp;
	try {
		if (
			realpathSync(parent) !== parent ||
			lstatSync(parent).dev !== lstatSync(root).dev
		)
			return false;
		temp = mkdtempSync(`${path}-`);
	} catch {
		return false;
	}
	try {
		mkdirSync(join(temp, 'project'));
		mkdirSync(join(temp, 'backup'));
		persist(temp, 'owner-0', { pid: process.pid, root });
		renameSync(temp, path);
	} catch (err) {
		rmSync(temp, { force: true, recursive: true });
		throw err;
	}
	sync(parent);

	return true;
};
export const beginRepair = (root: string) => {
	if (find(root))
		throw new DoctorError(
			'Run absolute doctor to inspect the pending repair first.'
		);
	for (const path of locations(root)) {
		if (create(root, path)) return path;
	}
	throw new DoctorError(
		'Doctor needs a writable project parent or home directory on the same filesystem.'
	);
};
// Detach atomically before deleting anything. A crash during cleanup must never
// make a committed installation look like a partially restored transaction.
export const finishRepair = (dir: string) => {
	const detached = `${dir}-done-${crypto.randomUUID()}`;
	renameSync(dir, detached);
	sync(dirname(dir));
	rmSync(detached, { force: true, recursive: true });
};
// Match by relative tree metadata so the same stamps survive a directory rename.
const stamp = (file: string) => (stat(file) ? treeStamp(file) : '');
export const move = (from: string, target: string) => {
	if (stat(target))
		throw new DoctorError(`Repair target occupied. Check ${target}`);
	renameSync(from, target);
	sync(dirname(from));
	sync(dirname(target));
};
// Each path may be untouched, displaced, or promoted. Reconstruct the actual
// state after a crash, including a second interruption during rollback.
const restorePlan = (entries: Entry[]) => {
	const moves: Swap[] = [];
	[...entries].reverse().forEach((entry) => {
		const { live, saved, fresh, before, after } = entry;
		const original = stamp(saved);
		const staged = stamp(fresh);
		const current = stamp(live);
		if (!original && current === before && staged === after) return;
		if (
			original === before &&
			((current === after && !staged) || (!current && staged === after))
		) {
			moves.push({
				...entry,
				fresh: current ? fresh : '',
				saved: original ? saved : ''
			});

			return;
		}
		throw new DoctorError(
			`Recovery conflict at ${live}. Keep the backup at ${dirname(saved)} and inspect both copies.`
		);
	});

	return moves;
};
const restore = (moves: Swap[]) => {
	for (const { live, fresh, saved } of moves) {
		if (fresh) move(live, fresh);
		if (saved) move(saved, live);
	}
};
export const activateInstall = (
	dir: string,
	root: string,
	swaps: Swap[],
	transfer = move
) => {
	const entries = swaps.map((s) => ({
		...s,
		after: stamp(s.fresh),
		before: stamp(s.live)
	}));
	const records = entries.map(({ after, before, live }) => ({
		after,
		before,
		name: relative(root, live)
	}));
	const checksum = Bun.SHA256.hash(JSON.stringify(records), 'hex');
	persist(dir, 'journal.json', { checksum, records, version: 1 });
	try {
		entries.forEach(({ live, saved, fresh, before, after }) => {
			if (before) transfer(live, saved);
			if (after) transfer(fresh, live);
		});
	} catch {
		restore(restorePlan(entries));
		finishRepair(dir);
		throw new DoctorError(
			'Could not activate the staged install. Restored previous paths.'
		);
	}
	finishRepair(dir);
};
const loadEntries = (root: string, dir: string) => {
	const path = join(dir, 'journal.json');
	const backups = readdirSync(join(dir, 'backup'));
	if (!stat(path)) {
		if (backups.length)
			throw new DoctorError(`Missing recovery journal. Inspect ${dir}`);

		return [];
	}
	const journal = read(path);
	const seen = new Set<string>();
	const invalid = new DoctorError(`Invalid recovery journal. Inspect ${dir}`);
	if (
		!isRecord(journal) ||
		journal.version !== 1 ||
		!Array.isArray(journal.records) ||
		journal.checksum !==
			Bun.SHA256.hash(JSON.stringify(journal.records), 'hex')
	)
		throw invalid;
	const data = journal.records;
	if (
		!data.length ||
		backups.some(
			(name) =>
				!Number.isSafeInteger(Number(name)) ||
				Number(name) >= data.length ||
				String(Number(name)) !== name ||
				Number(name) < 0
		)
	)
		throw invalid;

	return data.map((item: unknown, index: number): Entry => {
		if (!isRecord(item)) throw invalid;
		const { name, before, after } = item;
		if (
			typeof name !== 'string' ||
			typeof before !== 'string' ||
			typeof after !== 'string' ||
			!/^([a-f0-9]{64})?$/u.test(before) ||
			!/^([a-f0-9]{64})?$/u.test(after)
		)
			throw invalid;
		// Split on both separators: Windows accepts `/` too, so a name split
		// on `\` alone let `../node_modules` through as one segment.
		const parts = name.split(/[\\/]/u);
		if (
			seen.has(name) ||
			(name.includes('\\') && sep !== '\\') ||
			parts.some(
				(p) => !p || p === '.' || p === '..' || p.includes(':')
			) ||
			parts.slice(0, parts.length - 1).includes('node_modules') ||
			!(
				basename(name) === 'node_modules' ||
				[...locks, 'package.json'].includes(name)
			)
		)
			throw invalid;
		seen.add(name);
		const live = join(root, name);
		const fresh = join(dir, 'project', name);
		const saved = join(dir, 'backup', String(index));
		for (const file of [live, fresh, saved]) {
			if (
				realpathSync(dirname(file)) !== dirname(file) ||
				stat(file)?.isSymbolicLink()
			)
				throw invalid;
		}

		return { after, before, fresh, live, saved };
	});
};
const checkOwner = (pid: number) => {
	try {
		process.kill(pid, 0);
		throw busy();
	} catch (error) {
		if (!isRecord(error) || error.code !== 'ESRCH') throw busy();
	}
};
const groupAndOthers = 0o077;
// Each recovery appends a new owner with an exclusive hard link. Two
// processes observing a dead owner cannot both acquire the next slot.
const claim = (root: string, dir: string, apply: boolean) => {
	const info = lstatSync(dir);
	if (
		!info.isDirectory() ||
		realpathSync(dir) !== dir ||
		(process.getuid &&
			(info.uid !== process.getuid() ||
				(info.mode & groupAndOthers) !== 0))
	)
		throw new DoctorError(`Unsafe recovery directory. Inspect ${dir}`);
	let index = 0;
	do {
		const owner = read(join(dir, `owner-${index}`));
		if (
			!isRecord(owner) ||
			owner.root !== root ||
			typeof owner.pid !== 'number' ||
			!Number.isSafeInteger(owner.pid) ||
			owner.pid <= 0
		)
			throw new DoctorError(`Invalid repair owner at ${dir}`);
		checkOwner(owner.pid);
		index++;
	} while (stat(join(dir, `owner-${index}`)));
	if (apply) {
		persist(dir, `owner-${index}`, { pid: process.pid, root });
		if (lstatSync(dir).ino !== info.ino) throw busy();
	}
};
const completeRecovery = (dir: string, moves: Swap[]) => {
	restore(moves);
	finishRepair(dir);
};
type RecoveryOptions = { fix: boolean; dryRun: boolean };
const recover = (root: string, dir: string, options: RecoveryOptions) => {
	const apply = options.fix && !options.dryRun;
	try {
		claim(root, dir, apply);
		const entries = loadEntries(root, dir);
		const moves = restorePlan(entries);
		if (apply) completeRecovery(dir, moves);

		return {
			action: entries.length
				? 'Restore interrupted dependency installation'
				: 'Remove interrupted staging directory',
			applied: apply,
			root
		};
	} catch (error) {
		if (error instanceof DoctorError) throw error;
		throw new DoctorError(
			`Could not safely recover the installation. Inspect ${dir}`
		);
	}
};
export const recoverInstall = (cwd: string, options: RecoveryOptions) => {
	let root = realpathSync(cwd);
	for (;;) {
		const dir = find(root);
		if (dir) return recover(root, dir, options);
		if (dirname(root) === root) return null;
		root = dirname(root);
	}
};
