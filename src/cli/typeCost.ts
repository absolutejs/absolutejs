import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import type TypeScript from 'typescript';
import { isRecord } from './config/guards';

/*
 * What a project costs to type-check, measured with its own TypeScript and
 * tsconfig (incremental off, so a saved build state can't stand in for the
 * work). Type-aware lint and editors pay this in every process, so a project
 * whose program needs gigabytes runs out of memory in a small workspace long
 * before anyone sees why.
 *
 * Measured on embroidery-place (2026-11-28): 4,180 files, 1.6 GB, 26 s; a
 * quarter of its declarations were one package installed twice (an adapter
 * pinning its own Stripe), and a third of its check time went to an Eden
 * client typed from the whole server and the files using it.
 */

const NODE_MODULES = '/node_modules/';
const EDEN_FACTORIES = new Set(['treaty', 'edenTreaty']);
const TOP_FILES = 5;
const TOP_PACKAGES = 8;
// A second copy smaller than this costs too little to be worth naming.
const MIN_DUPLICATE_LINES = 1000;

export type TypeCostFile = { file: string; milliseconds: number };
export type TypeCostPackage = { files: number; lines: number; name: string };
export type TypeCostDuplicate = {
	copies: Array<{ path: string; version: string | null }>;
	lines: number;
	name: string;
};
export type TypeCostEdenClient = {
	endpoints: number;
	file: string;
	line: number;
	typeName: string;
};
export type TypeCostReport = {
	checkMs: number;
	declarationLines: number;
	duplicates: TypeCostDuplicate[];
	edenClients: TypeCostEdenClient[];
	files: number;
	instantiations: number | null;
	memoryBytes: number;
	packages: TypeCostPackage[];
	projectLines: number;
	slowestFiles: TypeCostFile[];
	types: number | null;
};

const isTypeScript = (value: unknown): value is typeof TypeScript =>
	isRecord(value) &&
	typeof value.createProgram === 'function' &&
	typeof value.getParsedCommandLineOfConfigFile === 'function';

/** A package's name and the directory it was installed in, from a path
 *  inside node_modules (the last one, so nested copies are their own). */
export const packageOf = (path: string) => {
	const marker = path.lastIndexOf(NODE_MODULES);
	if (marker === -1) return null;
	const rest = path.slice(marker + NODE_MODULES.length).split('/');
	const [first = '', second = ''] = rest;
	const name = first.startsWith('@') ? `${first}/${second}` : first;
	if (!name || name.startsWith('.')) return null;

	return {
		name,
		root: path.slice(0, marker + NODE_MODULES.length) + name
	};
};

const versionAt = (root: string) => {
	try {
		const manifest: unknown = JSON.parse(
			readFileSync(join(root, 'package.json'), 'utf-8')
		);

		return isRecord(manifest) && typeof manifest.version === 'string'
			? manifest.version
			: null;
	} catch {
		return null;
	}
};

/* A program method TypeScript only declares internally (the counts
 * --extendedDiagnostics prints), or null where this version lacks it. */
const programCount = (program: object, method: string) => {
	const counter: unknown = Reflect.get(program, method);

	return typeof counter === 'function' ? Number(counter.call(program)) : null;
};

/** The packages behind the program's declarations, and those installed
 *  more than once. */
export const declarationSources = (
	files: Array<{ lines: number; path: string }>
) => {
	const byName = new Map<
		string,
		{ files: number; lines: number; roots: Map<string, number> }
	>();
	for (const { lines, path } of files) {
		const found = packageOf(path);
		if (!found) continue;
		const entry = byName.get(found.name) ?? {
			files: 0,
			lines: 0,
			roots: new Map<string, number>()
		};
		entry.files += 1;
		entry.lines += lines;
		entry.roots.set(found.root, (entry.roots.get(found.root) ?? 0) + lines);
		byName.set(found.name, entry);
	}
	const packages: TypeCostPackage[] = [...byName]
		.map(([name, entry]) => ({
			files: entry.files,
			lines: entry.lines,
			name
		}))
		.sort((left, right) => right.lines - left.lines);
	const duplicates: TypeCostDuplicate[] = [...byName]
		.filter(
			([, entry]) =>
				entry.roots.size > 1 && entry.lines >= MIN_DUPLICATE_LINES
		)
		.map(([name, entry]) => ({
			copies: [...entry.roots.keys()].map((root) => ({
				path: root,
				version: versionAt(root)
			})),
			lines: entry.lines,
			name
		}))
		.sort((left, right) => right.lines - left.lines);

	return { duplicates, packages };
};

/* Every Eden client and how many endpoints its type spans. Each file using a
 * client expands its route types, so a client over the whole server (often
 * `treaty<Server>`, hundreds of routes) costs every one of those files what a
 * client per sub-app (`treaty<typeof catalogRoutes>`, a few dozen) costs
 * once. Endpoints are counted in Elysia's route type (`~Routes`, or
 * `_routes` before 1.2): a leaf is an object with a `response`. */
const ROUTE_PROPERTIES = ['~Routes', '_routes'];
const MAX_ROUTE_DEPTH = 16;
const edenClients = (
	typescript: typeof TypeScript,
	program: TypeScript.Program,
	sources: TypeScript.SourceFile[]
) => {
	const checker = program.getTypeChecker();
	const clients: TypeCostEdenClient[] = [];
	const countEndpoints = (type: TypeScript.Type, depth: number): number => {
		if (depth > MAX_ROUTE_DEPTH) return 0;
		if (type.getProperty('response')) return 1;

		return type
			.getProperties()
			.reduce(
				(sum, property) =>
					sum +
					countEndpoints(
						checker.getTypeOfSymbol(property),
						depth + 1
					),
				0
			);
	};
	const endpointsOf = (argument: TypeScript.TypeNode) => {
		const app = checker.getTypeFromTypeNode(argument);
		const routes = ROUTE_PROPERTIES.map((name) =>
			app.getProperty(name)
		).find((property) => property !== undefined);

		return routes
			? countEndpoints(checker.getTypeOfSymbol(routes), 0)
			: null;
	};
	const visit = (source: TypeScript.SourceFile, node: TypeScript.Node) => {
		const [argument] =
			typescript.isCallExpression(node) &&
			typescript.isIdentifier(node.expression) &&
			EDEN_FACTORIES.has(node.expression.text)
				? (node.typeArguments ?? [])
				: [];
		const endpoints = argument ? endpointsOf(argument) : null;
		if (argument && endpoints !== null)
			clients.push({
				endpoints,
				file: source.fileName,
				line:
					source.getLineAndCharacterOfPosition(node.getStart()).line +
					1,
				typeName: argument.getText(source)
			});
		typescript.forEachChild(node, (child) => visit(source, child));
	};
	for (const source of sources) visit(source, source);

	return clients.sort((left, right) => right.endpoints - left.endpoints);
};

/* The JS heap still live after a full collection, with the program held:
 * what tsc's "Memory used" reports, not the process's resident size. */
const heldBytes = () => {
	Bun.gc(true);

	return process.memoryUsage().heapUsed;
};

/** Type-checks the project once, file by file, and says what it cost.
 *  Null when the project has no TypeScript or no tsconfig. */
export const measureTypeCost = (cwd: string) => {
	let loaded: unknown;
	try {
		loaded = createRequire(join(cwd, 'package.json'))('typescript');
	} catch {
		return null;
	}
	if (!isTypeScript(loaded)) return null;
	const typescript = loaded;
	const configPath = typescript.findConfigFile(
		cwd,
		typescript.sys.fileExists
	);
	if (!configPath) return null;
	const parsed = typescript.getParsedCommandLineOfConfigFile(
		configPath,
		{ incremental: false, noEmit: true },
		{
			...typescript.sys,
			onUnRecoverableConfigFileDiagnostic: () => undefined
		}
	);
	if (!parsed) return null;
	const program = typescript.createProgram({
		options: { ...parsed.options, incremental: false, noEmit: true },
		rootNames: parsed.fileNames
	});
	const all = program.getSourceFiles();
	const project = all.filter(
		(source) =>
			!source.isDeclarationFile && !source.fileName.includes(NODE_MODULES)
	);
	// The checker's own setup is charged here, not to the first file.
	program.getGlobalDiagnostics();
	const started = performance.now();
	const timed = project.map((source) => {
		const before = performance.now();
		program.getSemanticDiagnostics(source);

		return {
			file: relative(cwd, source.fileName),
			milliseconds: Math.round(performance.now() - before)
		};
	});
	const checkMs = Math.round(performance.now() - started);
	const lines = all.map((source) => ({
		lines: source.getLineStarts().length,
		path: source.fileName
	}));
	const { duplicates, packages } = declarationSources(lines);
	const report: TypeCostReport = {
		checkMs,
		declarationLines: lines
			.filter(({ path }) => path.includes(NODE_MODULES))
			.reduce((sum, entry) => sum + entry.lines, 0),
		duplicates,
		edenClients: edenClients(typescript, program, project).map(
			(client) => ({ ...client, file: relative(cwd, client.file) })
		),
		files: all.length,
		instantiations: programCount(program, 'getInstantiationCount'),
		memoryBytes: heldBytes(),
		packages: packages.slice(0, TOP_PACKAGES),
		projectLines: project.reduce(
			(sum, source) => sum + source.getLineStarts().length,
			0
		),
		slowestFiles: timed
			.sort((left, right) => right.milliseconds - left.milliseconds)
			.slice(0, TOP_FILES),
		types: programCount(program, 'getTypeCount')
	};

	return report;
};
