import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	statfsSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DoctorError } from '@absolutejs/doctor';
import { isRecord } from './config/guards';

export const locks = ['bun.lock', 'bun.lockb'];
export const stat = (path: string) =>
	lstatSync(path, { throwIfNoEntry: false });
const inputs = [
	'package.json',
	...locks,
	'bunfig.toml',
	'.npmrc',
	'package-lock.json',
	'pnpm-lock.yaml',
	'yarn.lock'
];
const inside = (root: string, path: string) => path.startsWith(root + sep);

const assertInput = (root: string, path: string) => {
	if (!inside(root, path) || realpathSync(path) !== path)
		throw new DoctorError(
			`Cannot stage a linked or external install input. Check ${path}`
		);
};

const workspacePatterns = (value: unknown) => {
	const patterns = isRecord(value) ? value.packages : value;
	if (!Array.isArray(patterns)) return [];

	return patterns.map((item: unknown) => {
		if (
			typeof item !== 'string' ||
			isAbsolute(item) ||
			item.includes('..') ||
			item.startsWith('!') ||
			item.includes('\\')
		)
			throw new DoctorError('Unsafe workspace pattern.');

		return new Bun.Glob(item.replace(/^\.\/|\/$/gu, ''));
	});
};

// Walk without following links or scanning installed dependency trees.
const workspaceRoots = (root: string, manifest: Record<string, unknown>) => {
	const patterns = workspacePatterns(manifest.workspaces);
	const workspaces = [root];
	if (!patterns.length) return workspaces;
	const pending = [root];
	for (const dir of pending) {
		const entries = readdirSync(dir, { withFileTypes: true });
		entries.forEach((entry) => {
			if (entry.name === 'node_modules' || entry.name === '.git') return;
			const path = join(dir, entry.name);
			const matches = patterns.some((pattern) =>
				pattern.match(relative(root, path).split(sep).join('/'))
			);
			if (matches && entry.isSymbolicLink())
				throw new DoctorError(
					`Cannot stage a linked workspace. Check ${path}`
				);
			if (!entry.isDirectory()) return;
			pending.push(path);
			if (matches && stat(join(path, 'package.json')))
				workspaces.push(path);
		});
	}

	return workspaces;
};

const localInputs = (dir: string, manifest: Record<string, unknown>) => {
	const paths: string[] = [];
	for (const field of [
		'dependencies',
		'devDependencies',
		'optionalDependencies',
		'peerDependencies',
		'overrides',
		'patchedDependencies'
	]) {
		const group = manifest[field];
		if (!isRecord(group)) continue;
		Object.values(group).forEach((value: unknown) => {
			if (typeof value !== 'string') return;
			if (
				field === 'patchedDependencies' ||
				/^(file:|link:|\.{1,2}\/|\/)/u.test(value)
			)
				paths.push(resolve(dir, value.replace(/^(file:|link:)/u, '')));
		});
	}

	return paths;
};

const localFiles = (root: string, dir: string, files: Set<string>) => {
	assertInput(root, dir);
	if (statSync(dir).isFile()) {
		files.add(dir);

		return;
	}
	if (!statSync(dir).isDirectory())
		throw new DoctorError('Expected a local package directory or file.');
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === '.git') continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) localFiles(root, path, files);
		else if (entry.isFile()) files.add(path);
		else
			throw new DoctorError(
				`Unsupported local dependency input. Check ${path}`
			);
	}
};

const readPackage = (path: string) => {
	const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
	if (!isRecord(manifest)) throw new DoctorError('Invalid package manifest.');

	return manifest;
};

const collectInputs = (root: string, workspaces: string[]) => {
	const files = new Set(inputs.map((name) => join(root, name)));
	const pending = new Set(workspaces);
	for (const dir of pending) {
		const path = join(dir, 'package.json');
		assertInput(root, path);
		files.add(path);
		localInputs(dir, readPackage(path)).forEach((local) => {
			if (!inside(root, local))
				throw new DoctorError(
					`Local dependency outside the install root. Check ${local}`
				);
			if (!stat(local)) return;
			localFiles(root, local, files);
			if (stat(local)?.isDirectory() && stat(join(local, 'package.json')))
				pending.add(local);
		});
	}

	return files;
};

type SpaceEstimate = { bytes: number };
const headroom = 16_777_216;
export const checkSpace = (bytes: number, available: number) => {
	const needed = bytes + headroom;
	if (available < needed)
		throw new DoctorError(
			`Insufficient disk space for staged install. Estimated ${needed} bytes including headroom, ${available} available.`
		);
};
export const installDirectories = (root: string) =>
	workspaceRoots(root, readPackage(join(root, 'package.json'))).map((dir) =>
		join(dir, 'node_modules')
	);
export const stageInputs = (root: string, stage: string, stale: string[]) => {
	const workspaces = workspaceRoots(
		root,
		readPackage(join(root, 'package.json'))
	);
	const modules = workspaces.map((dir) => join(dir, 'node_modules'));
	if (stale.some((path) => !modules.some((dir) => inside(dir, path))))
		throw new DoctorError(
			'Cannot stage dependencies outside the declared workspaces.'
		);
	const files = collectInputs(root, workspaces);
	const state = new Map<string, string>();
	const estimate: SpaceEstimate = { bytes: 0 };
	for (const dir of modules) {
		if (stat(dir) && !lstatSync(dir).isDirectory())
			throw new DoctorError(
				`Cannot replace a linked dependency directory. Check ${dir}`
			);
		state.set(dir, treeStamp(dir, estimate));
	}
	for (const path of files) {
		if (!stat(path)) continue;
		assertInput(root, path);
		if (!lstatSync(path).isFile())
			throw new DoctorError('Expected a regular install input.');
		state.set(path, treeStamp(path, estimate));
	}
	const disk = statfsSync(stage);
	checkSpace(estimate.bytes, disk.bavail * disk.bsize);
	for (const path of files) {
		if (!state.has(path)) continue;
		const target = join(stage, relative(root, path));
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(path, target);
	}
	const verify = () => {
		const current = workspaceRoots(
			root,
			readPackage(join(root, 'package.json'))
		);
		const now = collectInputs(root, current);
		if (
			current.length !== workspaces.length ||
			now.size !== files.size ||
			[...now].some(
				(path) =>
					!files.has(path) || Boolean(stat(path)) !== state.has(path)
			)
		)
			throw new DoctorError('Install inputs changed during repair.');
		for (const [path, stamp] of state) {
			if (treeStamp(path) !== stamp)
				throw new DoctorError(
					`Concurrent change detected. Retry after checking ${path}`
				);
		}
	};

	return { modules, verify };
};
// Include nested metadata and link targets without following workspace links.
export const treeStamp = (root: string, estimate?: SpaceEstimate) => {
	const hash = new Bun.CryptoHasher('sha256');
	const visit = (path: string) => {
		const entry = lstatSync(path);
		if (estimate) estimate.bytes += entry.size;
		hash.update(
			JSON.stringify([
				relative(root, path),
				entry.dev,
				entry.ino,
				entry.size,
				entry.mtimeMs,
				entry.mode
			])
		);
		if (entry.isSymbolicLink()) hash.update(readlinkSync(path));
		if (!entry.isDirectory()) return;
		for (const name of readdirSync(path).sort()) visit(join(path, name));
	};
	if (stat(root)) visit(root);

	return hash.digest('hex');
};
