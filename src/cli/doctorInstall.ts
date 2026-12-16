import {
	copyFileSync,
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DoctorError, type Repair } from '@absolutejs/doctor';
import { typeGraphCoherence, type TypeGraphReport } from './typeGraphCoherence';

type Plan = NonNullable<ReturnType<typeof typeGraphCoherence.planTypeGraph>>;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const regular = (path: string) => {
	const file = stat(path);

	return file?.isFile() && file.nlink === 1;
};
// Never run project, workspace or trusted dependency hooks during repairs.
// Keep the preview and failure report tied to the exact arguments we execute.
const installArgs = ['install', '--force', '--ignore-scripts'];
const installCommand = `bun ${installArgs.join(' ')}`;
const installDependencies = (cwd: string) =>
	Bun.spawnSync([process.execPath, ...installArgs], {
		cwd,
		stderr: 'ignore',
		stdout: 'ignore'
	}).success;

const replaceManifest = (
	plan: Plan,
	backup: string,
	expected: string,
	next: string
) => {
	const { path } = plan;
	const tmp = join(backup, 'next.json');
	writeFileSync(tmp, next, { flag: 'wx', mode: lstatSync(path).mode });
	if (!regular(path) || readFileSync(path, 'utf8') !== expected)
		throw new Error('Manifest changed');
	renameSync(tmp, path);
};

const tryRestore = (restore: () => void) => {
	try {
		restore();

		return true;
	} catch {
		return false;
	}
};
// A forced install can prune an empty node_modules or scope directory before it fails.
const restoreParent = (path: string) => {
	const missing: string[] = [];
	let dir = dirname(path);
	while (!stat(dir)) {
		if (basename(dir) !== 'node_modules' && !basename(dir).startsWith('@'))
			throw new Error('Original package parent missing');
		missing.unshift(dir);
		dir = dirname(dir);
	}
	if (realpathSync(dir) !== dir) throw new Error('Destination changed');
	for (const parent of missing) mkdirSync(parent);
};
const restoreCopies = (moved: Map<string, string>) =>
	Array.from(moved, ([path, source]) =>
		tryRestore(() => {
			restoreParent(path);
			if (stat(path)) throw new Error('Destination changed');
			renameSync(source, path);
		})
	).every(Boolean);
const backupInputs = (plan: Plan, backup: string) => {
	copyFileSync(plan.path, join(backup, 'package.json.original'));
	for (const name of ['bun.lock', 'bun.lockb']) {
		const lock = join(plan.root, name);
		if (stat(lock)) copyFileSync(lock, join(backup, `${name}.original`));
	}
};
const stageCopies = (
	paths: string[],
	backup: string,
	moved: Map<string, string>
) => {
	for (const dir of paths) {
		if (!stat(dir)?.isDirectory() || realpathSync(dir) !== dir)
			throw new Error('Package changed');
		const saved = join(backup, `copy-${moved.size}`);
		renameSync(dir, saved);
		moved.set(dir, saved);
	}
};
const applyPlan = (plan: Plan, install: typeof installDependencies) => {
	const { root, path, before, after, paths } = plan;
	const backup = mkdtempSync(join(root, '.absolute-doctor-'));
	const moved = new Map<string, string>();
	let edited = false;
	let started = false;
	try {
		backupInputs(plan, backup);
		if (before !== after) replaceManifest(plan, backup, before, after);
		edited = before !== after;
		stageCopies(paths, backup, moved);
		started = true;
		if (!install(root)) throw new Error('Installation failed');
	} catch {
		const copies = restoreCopies(moved);
		const restored =
			(!edited ||
				tryRestore(() =>
					replaceManifest(plan, backup, after, before)
				)) &&
			copies;
		if (restored && !started)
			rmSync(backup, { force: true, recursive: true });
		throw new DoctorError(
			[
				started
					? `${installCommand} failed. Installation may be partial. Check bun.lock, bun.lockb and node_modules.`
					: 'Could not stage dependency repair.',
				restored
					? 'Doctor restored its own edits.'
					: 'Some paths changed. Doctor preserved conflicting edits.',
				`Affected paths ${[path, ...paths].join(', ')}`,
				started || !restored
					? `Original files and any unrestored copies are in ${
							backup
						}.`
					: ''
			].join(' ')
		);
	}
	try {
		rmSync(backup, { force: true, recursive: true });
	} catch {
		throw new DoctorError(
			`Installed dependencies. Inspect leftover backup ${backup}`
		);
	}
};

type InstallOptions = { install: boolean; dryRun: boolean };
export const repairTypeGraph = (
	reports: TypeGraphReport[],
	options: InstallOptions,
	install = installDependencies
) => {
	let plan;
	try {
		plan = typeGraphCoherence.planTypeGraph(reports);
	} catch {
		throw new DoctorError(
			'Cannot safely plan dependency repairs. Check package.json and dependency paths.'
		);
	}
	if (!plan) return [];
	const { root, path, paths, changes } = plan;
	const permittedStatus = options.dryRun ? 'planned' : 'applied';
	const status: Repair['status'] = options.install
		? permittedStatus
		: 'skipped';
	const locks = ['bun.lock', 'bun.lockb'].map((name) => join(root, name));
	if (!regular(path) || locks.some((lock) => stat(lock) && !regular(lock)))
		throw new DoctorError(`Unsafe manifest or lockfile. Check ${root}`);
	const result: Repair[] = [];
	if (changes.length)
		result.push({
			action: `Align overrides ${changes.join(', ')}`,
			status,
			target: path
		});
	for (const target of paths)
		result.push({ action: 'Replace stale package', status, target });
	result.push({
		action: `Run ${installCommand} and refresh lockfile. Lifecycle scripts are disabled.`,
		status,
		target: root
	});
	if (!options.install)
		return result.map((r) => ({
			...r,
			reason: 'Requires --fix --install.'
		}));
	if (!options.dryRun) applyPlan(plan, install);

	return result;
};
