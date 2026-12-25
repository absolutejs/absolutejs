import { isTestFile } from '../testFiles';
import { readServerSource } from '../serverSource';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { Loader } from 'bun';
import type * as TS from 'typescript';
import { isAbsoluteServerEntryCopyPath } from '../serverEntryCopies';
import {
	analyzeModule,
	ANALYZER_VERSION,
	facadeSource,
	resolveFrom,
	type HotModuleAnalysis,
	type HotModuleRejection
} from './analyze';
import { currentTag, installHotRuntime, setAnalysis } from './runtime';

/* Serves the app's server modules through the hot runtime: importers get a
 * facade, `?absolute-hot=N` loads get the rewritten implementation (see
 * docs/BACKEND_HMR.md). Packages, AbsoluteJS itself, build output,
 * framework page directories, the config and tests load untouched. */

type HotPluginOptions = {
	root: string;
	entryPath: string;
	configPath: string;
	/** Directories whose files are never managed (framework pages, build
	 *  output, assets). */
	excludedDirs: string[];
	/** The app's own workspace packages: source outside `root` that the
	 *  server imports, edited in place like the app's own files instead of
	 *  restarting the server. */
	extraRoots?: string[];
};

type Analysis = HotModuleAnalysis | HotModuleRejection;
type InstalledOptions = HotPluginOptions & { cacheDir: string };
export type HotPluginState = {
	installed: InstalledOptions | undefined;
	analyses: Map<string, { source: string; analysis: Analysis }>;
};

const HOT_QUERY = /^absolute-hot=(\d+)$/;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const GENERATED =
	/(?:^|[\\/])(?:build|generated|compiled|indexes|\.absolutejs|node_modules|dist)(?:[\\/]|$)/;
const ABSOLUTE_ROOT = resolve(import.meta.dir, '..', '..', '..');

const TS_LOADER: Loader = 'ts';
/* Bun's own loaders: `.js` is parsed as JSX, as the production build and
 * Next both accept (`components/Pixel.js` returning `<div>`); `js` here
 * failed such a module in dev only, with "Unexpected <". */
const LOADERS: Record<string, Loader> = {
	'.cjs': 'js',
	'.js': 'jsx',
	'.jsx': 'jsx',
	'.mjs': 'js',
	'.tsx': 'tsx'
};
export const loaderFor = (path: string) => LOADERS[extname(path)] ?? TS_LOADER;

const realPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const escapeRegex = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let typescript: typeof TS | undefined;
const loadTypescript = async () => {
	typescript ??= await import('typescript');

	return typescript;
};

// On globalThis, like the runtime's records: every bundle that asks whether
// a file is managed must see the one installed plugin.
const shared = (globalThis.__absoluteHotPlugin ??= {
	analyses: new Map(),
	installed: undefined
});
const { analyses } = shared;

/** Whether the hot runtime manages `path` (an absolute file path). */
export const isHotManaged = (path: string) => {
	const state = shared.installed;
	if (!state) return false;
	const file = realPath(path);
	if (!SOURCE.test(file)) return false;
	const root = [state.root, ...(state.extraRoots ?? [])].find((candidate) =>
		file.startsWith(`${candidate}${sep}`)
	);
	if (root === undefined) return false;
	if (file.startsWith(`${ABSOLUTE_ROOT}${sep}src${sep}`)) return false;
	if (file.startsWith(`${ABSOLUTE_ROOT}${sep}dist${sep}`)) return false;
	if (GENERATED.test(file.slice(root.length))) return false;
	if (isTestFile(file)) return false;
	if (file === state.configPath) return false;
	if (isAbsoluteServerEntryCopyPath(file)) return false;

	return !state.excludedDirs.some(
		(dir) => file === dir || file.startsWith(`${dir}${sep}`)
	);
};

const isAnalysis = (value: unknown): value is Analysis => {
	if (typeof value !== 'object' || value === null) return false;
	const status = Reflect.get(value, 'ok');
	if (status === false)
		return typeof Reflect.get(value, 'reason') === 'string';

	return (
		status === true &&
		typeof Reflect.get(value, 'code') === 'string' &&
		typeof Reflect.get(value, 'exports') === 'object' &&
		Array.isArray(Reflect.get(value, 'reexports')) &&
		Array.isArray(Reflect.get(value, 'plan'))
	);
};

const cachePath = (cacheDir: string, key: string) =>
	join(cacheDir, `${key}.json`);

const readCached = (key: string) => {
	const state = shared.installed;
	if (!state) return undefined;
	try {
		const cached: unknown = JSON.parse(
			readFileSync(cachePath(state.cacheDir, key), 'utf-8')
		);

		return isAnalysis(cached) ? cached : undefined;
	} catch {
		return undefined;
	}
};

const writeCached = (key: string, analysis: Analysis) => {
	const state = shared.installed;
	if (!state) return;
	try {
		writeFileSync(cachePath(state.cacheDir, key), JSON.stringify(analysis));
	} catch {
		// A cache write failure only costs the next boot a parse.
	}
};

const analyzeFresh = async (canonicalPath: string, source: string) => {
	const typescriptModule = await loadTypescript();

	return analyzeModule(
		typescriptModule,
		canonicalPath,
		source,
		resolveFrom(canonicalPath, isHotManaged)
	);
};

/** Analyse `source` as module `canonicalPath`, from the disk cache when the
 *  same source was analysed before. */
export const analyzeSource = async (canonicalPath: string, source: string) => {
	const memo = analyses.get(canonicalPath);
	if (memo && memo.source === source) return memo.analysis;
	const key = Bun.hash(
		`${ANALYZER_VERSION}\u0000${canonicalPath}\u0000${source}`
	).toString(36);
	const cached = readCached(key);
	const analysis = cached ?? (await analyzeFresh(canonicalPath, source));
	if (!cached) writeCached(key, analysis);
	analyses.set(canonicalPath, { analysis, source });

	return analysis;
};

const loadImplementation = async (canonicalPath: string, filePath: string) => {
	const source = readServerSource(filePath);
	const analysis = await analyzeSource(canonicalPath, source);
	if (!analysis.ok) return { contents: source, loader: loaderFor(filePath) };
	setAnalysis(canonicalPath, analysis, source);

	return { contents: analysis.code, loader: loaderFor(filePath) };
};

const loadFacade = async (path: string) => {
	const source = readServerSource(path);
	const analysis = await analyzeSource(path, source);
	if (!analysis.ok) return { contents: source, loader: loaderFor(path) };

	return {
		contents: facadeSource(
			path,
			`${path}?absolute-hot=${currentTag(path)}`,
			analysis
		),
		// The module's own loader: re-exports are copied as written, and
		// may carry TypeScript (`export { x, type T } from`).
		loader: loaderFor(path)
	};
};

const SEPARATOR = '[\\\\/]';

/** A filter matching exactly the files this plugin manages. Bun's `onLoad`
 *  cannot hand a file back to the default loader once matched — and a
 *  CommonJS package served as module source loses its named exports — so
 *  everything unmanaged must not match at all. */
export const installHotModulePlugin = async (options: HotPluginOptions) => {
	try {
		await loadTypescript();
	} catch {
		return false;
	}
	const root = realPath(resolve(options.root));
	const cacheDir = join(root, '.absolutejs', 'hot');
	mkdirSync(cacheDir, { recursive: true });
	const installed: InstalledOptions = {
		...options,
		cacheDir,
		configPath: realPath(resolve(options.configPath)),
		entryPath: realPath(resolve(options.entryPath)),
		excludedDirs: options.excludedDirs.map((dir) => realPath(resolve(dir))),
		extraRoots: (options.extraRoots ?? [])
			.map((dir) => realPath(resolve(dir)))
			.filter((dir) => dir !== root),
		root
	};
	shared.installed = installed;
	installHotRuntime();
	const { entryPath } = installed;
	Bun.plugin({
		name: 'absolute-backend-hmr',
		setup(build) {
			build.onLoad({ filter: managedFilter(installed) }, async (args) => {
				const queryStart = args.path.indexOf('?');
				const filePath =
					queryStart === -1
						? args.path
						: args.path.slice(0, queryStart);
				const query =
					queryStart === -1 ? '' : args.path.slice(queryStart + 1);
				if (isAbsoluteServerEntryCopyPath(filePath))
					return loadImplementation(entryPath, filePath);
				if (
					!isHotManaged(filePath) ||
					(query && !HOT_QUERY.test(query))
				)
					return {
						contents: readServerSource(filePath),
						loader: loaderFor(filePath)
					};
				const canonical = realPath(filePath);
				if (query) return loadImplementation(canonical, filePath);

				return loadFacade(canonical);
			});
		}
	});

	return true;
};
/* A path as a pattern matching either separator. Split before escaping:
 * escaping doubles Windows' `\`, and the split would then leave an empty
 * segment between the two. */
const segmentsPattern = (path: string) =>
	path.split(/[\\/]/).map(escapeRegex).join(SEPARATOR);
/* One root's managed files: its sources, minus generated output, tests,
 * the framework's own code, excluded directories and the config. */
const managedPattern = (
	root: string,
	options: Pick<HotPluginOptions, 'configPath' | 'excludedDirs'>
) => {
	const under = (dir: string) => {
		const rel = relative(root, dir);
		if (rel === '' || rel.startsWith('..')) return undefined;

		return `(?!${segmentsPattern(rel)}(?:${SEPARATOR}|\\?|$))`;
	};
	const excluded = [
		...options.excludedDirs,
		join(ABSOLUTE_ROOT, 'src'),
		join(ABSOLUTE_ROOT, 'dist')
	]
		.map(under)
		.filter((pattern): pattern is string => pattern !== undefined);
	const config = relative(root, options.configPath);
	const configPattern =
		config && !config.startsWith('..')
			? `(?!${segmentsPattern(config)}(?:\\?|$))`
			: '';

	return [
		`^${segmentsPattern(root)}${SEPARATOR}`,
		`(?!(?:[^?]*${SEPARATOR})?(?:node_modules|build|dist|generated|compiled|indexes|\\.absolutejs)${SEPARATOR})`,
		`(?![^?]*(?:\\.(?:spec|test)\\.[cm]?[jt]sx?|${SEPARATOR}__tests__${SEPARATOR}))`,
		...excluded,
		configPattern,
		`[^?]*\\.(?:m?[jt]sx?|mts|cts)(?:\\?.*)?$`
	].join('');
};

/** A filter for the app's files and its workspace packages' files. */
export const managedFilter = (options: HotPluginOptions & { root: string }) =>
	new RegExp(
		[options.root, ...(options.extraRoots ?? [])]
			.map((root) => `(?:${managedPattern(root, options)})`)
			.join('|')
	);
