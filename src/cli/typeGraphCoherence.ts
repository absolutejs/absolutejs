import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { isRecord } from './config/guards';

const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies'
] as const;

const TYPE_GRAPH_PACKAGES: readonly string[] = [
	'elysia',
	'typebox',
	'exact-mirror'
];

/** Angular runtime packages that must resolve to one physical copy. A
 *  second copy (for example one nested under `@absolutejs/absolute` when
 *  its peer range doesn't match the app's version) becomes a second
 *  module instance at runtime, and `inject()` then fails with NG0203. */
export const ANGULAR_RUNTIME_PACKAGES: readonly string[] = [
	'@angular/core',
	'@angular/common',
	'@angular/compiler',
	'@angular/platform-browser',
	'@angular/platform-server',
	'@angular/router',
	'@angular/forms',
	'@angular/animations'
];

type Manifest = Record<string, unknown>;
type PackageRequire = ReturnType<typeof createRequire>;
type Consumer = { manifest: Manifest; path: string };
type TargetInspection = {
	consumer?: Consumer;
	identity?: PackageIdentity;
	unresolved?: { consumer: string; packageName: string };
};

export type PackageIdentity = {
	consumer: string;
	packageName: string;
	packagePath: string;
	version: string;
};

export type TypeGraphReport = {
	identities: PackageIdentity[];
	installRoot: string;
	/** The packages this report inspected. */
	packages: readonly string[];
	unresolved: { consumer: string; packageName: string }[];
};

export const readManifest = (path: string) => {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));

		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
};

const dependencyRecord = (manifest: Manifest, field: string) => {
	const value = Reflect.get(manifest, field);

	return isRecord(value) ? value : {};
};

const dependencyNames = (manifest: Manifest) => [
	...new Set(
		DEPENDENCY_FIELDS.flatMap((field) =>
			Object.keys(dependencyRecord(manifest, field))
		)
	)
];

const declaresPackage = (manifest: Manifest, name: string) =>
	DEPENDENCY_FIELDS.some((field) =>
		Object.hasOwn(dependencyRecord(manifest, field), name)
	);

const manifestName = (manifest: Manifest, fallback: string) => {
	const name = Reflect.get(manifest, 'name');

	return typeof name === 'string' ? name : fallback;
};

const manifestVersion = (manifest: Manifest) => {
	const version = Reflect.get(manifest, 'version');

	return typeof version === 'string' ? version : 'unknown';
};

const packageJsonFromEntry = (entry: string, expectedName: string) => {
	let directory = dirname(entry);
	for (;;) {
		const candidate = join(directory, 'package.json');
		const manifest = readManifest(candidate);
		if (manifest && manifestName(manifest, '') === expectedName)
			return candidate;
		const parent = dirname(directory);
		if (parent === directory) return null;
		directory = parent;
	}
};

export const resolvePackageJson = (
	requireFromConsumer: PackageRequire,
	name: string
) => {
	try {
		const path = requireFromConsumer.resolve(`${name}/package.json`);
		if (existsSync(path)) return path;

		// Bun may still cache a nested package path after a forced reinstall.
		return (
			requireFromConsumer.resolve
				.paths(name)
				?.map((base) => join(base, name, 'package.json'))
				.find((candidate) => existsSync(candidate)) ?? null
		);
	} catch {
		try {
			return packageJsonFromEntry(
				requireFromConsumer.resolve(name),
				name
			);
		} catch {
			return null;
		}
	}
};

const findInstallRoot = (cwd: string) => {
	let directory = resolve(cwd);
	for (;;) {
		if (
			existsSync(join(directory, 'bun.lock')) ||
			existsSync(join(directory, 'bun.lockb'))
		) {
			return directory;
		}
		const parent = dirname(directory);
		if (parent === directory) return resolve(cwd);
		directory = parent;
	}
};

const findProjectManifest = (cwd: string, installRoot: string) => {
	let directory = resolve(cwd);
	for (;;) {
		const candidate = join(directory, 'package.json');
		if (existsSync(candidate)) return candidate;
		if (directory === installRoot) return join(installRoot, 'package.json');
		const parent = dirname(directory);
		if (parent === directory) return join(installRoot, 'package.json');
		directory = parent;
	}
};

const appendConsumer = (
	consumers: Consumer[],
	consumerPaths: Set<string>,
	path: string,
	manifest: Manifest | null
) => {
	const physicalPath = realpathSync(path);
	if (!manifest || consumerPaths.has(physicalPath)) return;
	consumerPaths.add(physicalPath);
	consumers.push({ manifest, path });
};

const inspectTarget = (
	consumer: Consumer,
	consumerName: string,
	target: string
): TargetInspection => {
	if (!declaresPackage(consumer.manifest, target)) return {};
	const path = resolvePackageJson(createRequire(consumer.path), target);
	if (!path) {
		return {
			unresolved: { consumer: consumerName, packageName: target }
		};
	}
	const manifest = readManifest(path) ?? {};

	return {
		consumer: { manifest, path },
		identity: {
			consumer: consumerName,
			packageName: target,
			packagePath: realpathSync(path),
			version: manifestVersion(manifest)
		}
	};
};

const collectInspection = (
	inspection: TargetInspection,
	consumers: Consumer[],
	consumerPaths: Set<string>,
	identities: PackageIdentity[],
	unresolved: TypeGraphReport['unresolved']
) => {
	if (inspection.identity) identities.push(inspection.identity);
	if (inspection.unresolved) unresolved.push(inspection.unresolved);
	if (!inspection.consumer) return;
	appendConsumer(
		consumers,
		consumerPaths,
		inspection.consumer.path,
		inspection.consumer.manifest
	);
};

const inspectTypeGraph = (
	cwd: string,
	packages: readonly string[] = TYPE_GRAPH_PACKAGES
): TypeGraphReport => {
	const installRoot = findInstallRoot(cwd);
	const rootManifestPath = join(installRoot, 'package.json');
	const rootManifest = readManifest(rootManifestPath) ?? {};
	const consumers: Consumer[] = [
		{ manifest: rootManifest, path: rootManifestPath }
	];
	const consumerPaths = new Set([realpathSync(rootManifestPath)]);
	const projectManifestPath = findProjectManifest(cwd, installRoot);
	appendConsumer(
		consumers,
		consumerPaths,
		projectManifestPath,
		readManifest(projectManifestPath)
	);
	const projectConsumers = [...consumers];

	projectConsumers.forEach((consumer) => {
		const projectRequire = createRequire(consumer.path);
		dependencyNames(consumer.manifest).forEach((dependency) => {
			const path = resolvePackageJson(projectRequire, dependency);
			if (!path) return;
			appendConsumer(consumers, consumerPaths, path, readManifest(path));
		});
	});

	const identities: PackageIdentity[] = [];
	const unresolved: TypeGraphReport['unresolved'] = [];
	for (const consumer of consumers) {
		const consumerName = manifestName(consumer.manifest, '<workspace>');
		const inspections = packages.map((target) =>
			inspectTarget(consumer, consumerName, target)
		);
		inspections.forEach((inspection) =>
			collectInspection(
				inspection,
				consumers,
				consumerPaths,
				identities,
				unresolved
			)
		);
	}

	return { identities, installRoot, packages, unresolved };
};

const duplicateTypeGraphPackages = (report: TypeGraphReport) =>
	report.packages.flatMap((name) => {
		const identities = report.identities.filter(
			(identity) => identity.packageName === name
		);
		const paths = [
			...new Set(identities.map((identity) => identity.packagePath))
		];

		return paths.length > 1 ? [{ identities, name, paths }] : [];
	});

type DuplicatePackage = ReturnType<typeof duplicateTypeGraphPackages>[number];

const preferredIdentity = (duplicate: DuplicatePackage, rootName: string) =>
	duplicate.identities.find((identity) => identity.consumer === rootName) ??
	duplicate.identities.toSorted(
		(left, right) => left.packagePath.length - right.packagePath.length
	)[0];

// Resolve the exact same preferred copy for the preview and the install.
const planTypeGraph = (reports: TypeGraphReport[]) => {
	const duplicates = reports.flatMap(duplicateTypeGraphPackages);
	const [first] = reports;
	if (!first || !duplicates.length) return null;
	const root = realpathSync(first.installRoot);
	const path = join(root, 'package.json');
	const before = readFileSync(path, 'utf8');
	const manifest: unknown = JSON.parse(before);
	if (!isRecord(manifest)) throw new Error('Invalid project manifest');
	const existing = Reflect.get(manifest, 'overrides');
	if (existing !== undefined && !isRecord(existing))
		throw new Error('Invalid overrides');
	const overrides: Manifest = isRecord(existing) ? existing : {};
	const changes: string[] = [];
	const stale = new Set<string>();
	const keep: string[] = [];
	const rootName = manifestName(manifest, '<workspace>');
	duplicates.forEach((duplicate) => {
		const selected = preferredIdentity(duplicate, rootName);
		if (
			!selected ||
			!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u.test(
				selected.version
			)
		)
			throw new Error('Unverified type graph version');
		keep.push(selected.packagePath);
		if (Reflect.get(overrides, duplicate.name) !== selected.version) {
			Reflect.set(overrides, duplicate.name, selected.version);
			changes.push(`${duplicate.name}@${selected.version}`);
		}
		for (const file of duplicate.paths) {
			if (file === selected.packagePath) continue;
			const dir = dirname(file);
			if (
				!dir.startsWith(root + sep) ||
				!dir.endsWith(sep + join('node_modules', duplicate.name)) ||
				readManifest(file)?.name !== duplicate.name
			)
				throw new Error('Unsafe duplicate package path');
			stale.add(dir);
		}
	});
	const paths = [...stale].filter(
		(dir) => ![...stale].some((parent) => dir.startsWith(parent + sep))
	);
	if (paths.some((dir) => keep.some((file) => file.startsWith(dir + sep))))
		throw new Error('Nested preferred package');
	Reflect.set(manifest, 'overrides', overrides);
	const after = changes.length
		? `${JSON.stringify(manifest, null, '\t')}\n`
		: before;

	return {
		after,
		before,
		changes,
		path,
		paths,
		root,
		targets: duplicates.map((d) => d.name)
	};
};

type TypeGraphCoherence = {
	duplicateTypeGraphPackages: typeof duplicateTypeGraphPackages;
	findInstallRoot: typeof findInstallRoot;
	inspectTypeGraph: typeof inspectTypeGraph;
	planTypeGraph: typeof planTypeGraph;
};
export const typeGraphCoherence: TypeGraphCoherence = {
	duplicateTypeGraphPackages,
	findInstallRoot,
	inspectTypeGraph,
	planTypeGraph
};
