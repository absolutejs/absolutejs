import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isRecord } from './config/guards';

/* Every physical copy of an `@absolutejs/*` package under an install root.
 *
 * Why this exists: an app had 40 nested, out-of-date `@absolutejs/*` copies
 * and a failing typecheck caused by one of them (`@absolutejs/agent` carried
 * its own `@absolutejs/mcp` 0.30.1 next to the app's 0.33.1), and `absolute
 * doctor` said "all good". Sibling packages depend on each other with 0.x
 * caret ranges (`^0.30.0` means `<0.31.0`), so every minor release of one
 * package leaves the packages that depend on it carrying their own older
 * copy. Two copies of a package mean two sets of types and two module
 * instances: values from one fail `instanceof` and type checks against the
 * other. The Elysia type-graph check already catches this for Elysia; this
 * is the same check for the AbsoluteJS packages themselves. */

const SCOPE = '@absolutejs';
const NODE_MODULES = 'node_modules';
const NOT_FOUND = -1;
/** A scoped package's path ends `@scope/name`: the scope is one segment
 *  before the last. */
const SCOPE_SEGMENT = -2;

export type PackageCopy = {
	/** The package that carries this copy in its own node_modules, or null
	 *  for the top-level copy. */
	carrier: string | null;
	name: string;
	path: string;
	version: string;
};

export type DuplicatedPackage = { copies: PackageCopy[]; name: string };

const readCopy = (directory: string) => {
	const manifestPath = join(directory, 'package.json');
	if (!existsSync(manifestPath)) return null;
	try {
		const manifest: unknown = JSON.parse(
			readFileSync(manifestPath, 'utf-8')
		);
		if (!isRecord(manifest)) return null;
		const { name, version } = manifest;
		if (typeof name !== 'string' || typeof version !== 'string')
			return null;

		return { name, version };
	} catch {
		// Not JSON: not a package this check can identify.
		return null;
	}
};

/** The package whose node_modules holds this path, read from the path
 *  itself: `.../node_modules/@absolutejs/agent/node_modules/@absolutejs/mcp`
 *  is carried by `@absolutejs/agent`. */
const carrierOf = (relativePath: string) => {
	const segments = relativePath.split(sep);
	const last = segments.lastIndexOf(NODE_MODULES);
	/* `lastIndexOf` with a negative start counts from the end, so the
	 * top-level copy (whose only node_modules is the first segment) must
	 * stop here rather than search again. */
	if (last <= 0) return null;
	const previous = segments.lastIndexOf(NODE_MODULES, last - 1);
	if (previous === NOT_FOUND) return null;
	const owner = segments.slice(previous + 1, last);

	return owner.join('/');
};

/** The directories (or links to them) directly inside `parent`, hidden
 *  ones such as `.bin` and `.cache` left out. */
const childDirectories = (parent: string) =>
	readdirSync(parent, { withFileTypes: true })
		.filter(
			(entry) =>
				!entry.name.startsWith('.') &&
				(entry.isDirectory() || entry.isSymbolicLink())
		)
		.map((entry) => entry.name);

/** Every package directory in a node_modules: `name` directly, and
 *  `@scope/name` one level down. */
const packageDirectories = (nodeModules: string) =>
	childDirectories(nodeModules).flatMap((name) =>
		name.startsWith('@')
			? childDirectories(join(nodeModules, name)).map((scoped) =>
					join(nodeModules, name, scoped)
				)
			: [join(nodeModules, name)]
	);

const collect = (
	installRoot: string,
	nodeModules: string,
	copies: PackageCopy[],
	visited: Set<string>
) => {
	if (!existsSync(nodeModules)) return;
	const real = realpathSync(nodeModules);
	if (visited.has(real)) return;
	visited.add(real);
	for (const directory of packageDirectories(nodeModules)) {
		const relativePath = relative(installRoot, directory);
		const inScope = relativePath.split(sep).at(SCOPE_SEGMENT) === SCOPE;
		const copy = inScope ? readCopy(directory) : null;
		if (copy)
			copies.push({
				...copy,
				carrier: carrierOf(relativePath),
				path: relativePath
			});
		collect(installRoot, join(directory, NODE_MODULES), copies, visited);
	}
};

/** Every `@absolutejs/*` copy installed under `installRoot`, nested ones
 *  included. */
export const duplicatedAbsolutePackages = (copies: readonly PackageCopy[]) => {
	const byName = new Map<string, PackageCopy[]>();
	for (const copy of copies) {
		const group = byName.get(copy.name) ?? [];
		group.push(copy);
		byName.set(copy.name, group);
	}
	const duplicated: DuplicatedPackage[] = [];
	for (const [name, group] of byName) {
		if (group.length > 1) duplicated.push({ copies: group, name });
	}

	return duplicated.sort((left, right) =>
		left.name.localeCompare(right.name)
	);
};
export const findAbsolutePackageCopies = (installRoot: string) => {
	const copies: PackageCopy[] = [];
	collect(installRoot, join(installRoot, NODE_MODULES), copies, new Set());

	return copies.sort((left, right) => left.path.localeCompare(right.path));
};

const shortName = (name: string) =>
	name.startsWith(`${SCOPE}/`) ? name.slice(SCOPE.length + 1) : name;

/** One line per duplicated package: each version, then where its copies
 *  sit, the top-level version first.
 *  `@absolutejs/mcp: 0.33.1 top level; 0.30.1 in agent` */
export const describeDuplicate = (duplicate: DuplicatedPackage) => {
	const byVersion = new Map<string, PackageCopy[]>();
	for (const copy of duplicate.copies) {
		const group = byVersion.get(copy.version) ?? [];
		group.push(copy);
		byVersion.set(copy.version, group);
	}
	const parts = [...byVersion].map(([version, copies]) => {
		const topLevel = copies.some((copy) => copy.carrier === null);
		const carriers = copies.flatMap((copy) =>
			copy.carrier === null ? [] : [shortName(copy.carrier)]
		);
		const where = [
			...(topLevel ? ['top level'] : []),
			...(carriers.length > 0 ? [`in ${carriers.join(', ')}`] : [])
		].join(', ');

		return { text: `${version} ${where}`, topLevel };
	});
	parts.sort((left, right) => Number(right.topLevel) - Number(left.topLevel));

	return `${duplicate.name}: ${parts.map((part) => part.text).join('; ')}`;
};
