import { mdxSource } from './mdx';
import { inlineCssImports } from './inlineCssImports';
import type { VueCompileCacheMissReason } from '../../types/vueCompileCache';
import { createBuildJournal } from './buildPerformance';
import { dedupeCssBlocks } from './dedupeCssBlocks';
import { withNavigationAutoEnable } from './navigationAutoEnable';
import { fileRouteFor } from './fileRoutes';
import { vueModuleOutputPath } from './vueModuleOutputPath';
import { withLayoutIslandPersist } from './layoutIslandPersist';
import { wrapVueRouteLayouts } from './vueRouteLayouts';
import { BASE_36_RADIX } from '../constants';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve
} from 'node:path';
import type {
	SFCDescriptor,
	compileScript as CompileScriptFn,
	compileStyle as CompileStyleFn,
	compileTemplate as CompileTemplateFn,
	parse as ParseFn
} from '@vue/compiler-sfc';
import { file, write } from 'bun';
import type {
	TsHelperEmitInput,
	VueSfcCompileInput,
	VueSfcCompileOutput
} from '../../types/workerPool';
import { toKebab } from '../utils/stringModifiers';
import { loadVueCompiler } from '../utils/vueCompiler';
import { getFrameworkGeneratedDir } from '../utils/generatedDir';
import { resolvePackageImport } from './resolvePackageImport';
import { parseVueSpaRoutes, type ParsedVueSpaRoute } from './parseVueSpaRoutes';
import { addAutoRouterSetupApp } from './vueAutoRouterTransform';
import { getBuildWorkerPool } from './workerPool';
import { devProfileEnabled } from '../utils/startupTimings';
import {
	addStyleImporter,
	compileStyleSource,
	isStylePath
} from './stylePreprocessor';
import type { StylePreprocessorConfig } from '../../types/build';
import { isAssetImport } from './assetImports';
import {
	hashParts,
	readVueCompileCacheEntry,
	vueCompileCacheEnabled,
	vueCompileCacheFingerprint,
	writeVueCompileCacheEntry,
	type VueCompileCacheEntry
} from './vueCompileCache';

const resolveDevClientDir = () => {
	const projectRoot = process.cwd();
	const fromSource = resolve(import.meta.dir, '../dev/client');

	if (existsSync(fromSource) && fromSource.startsWith(projectRoot)) {
		return fromSource;
	}

	const fromNodeModules = resolve(
		projectRoot,
		'node_modules/@absolutejs/absolute/dist/dev/client'
	);
	if (existsSync(fromNodeModules)) return fromNodeModules;

	return resolve(import.meta.dir, './dev/client');
};

const devClientDir = resolveDevClientDir();

const hmrClientPath = join(devClientDir, 'hmrClient.ts').replace(/\\/g, '/');

type BuildResult = {
	clientPath: string;
	serverPath: string;
	cssPaths: string[];
	cssCodes: string[];
	tsHelperPaths: string[];
	hmrId: string;
	/** Entries from `export const routes = defineRoutes([...])` when
	 *  this Vue file is an SPA-shell page. Drives the SSR child-route
	 *  CSS side manifest in `core/build.ts`. Empty/undefined for non-
	 *  entry-point files and entries that don't register routes. */
	spaRoutes?: ParsedVueSpaRoute[];
	/** Restart-surviving cache key (see `vueCompileCache.ts`). Unset when
	 *  the component is not cacheable (external style dependencies) or
	 *  the cache is disabled; parents of an uncacheable child are
	 *  uncacheable too. */
	cacheKey?: string;
};

// HMR change type detection
export type VueChangeType = 'style-only' | 'template-only' | 'script' | 'full';

// Descriptor caches for change detection
const scriptCache = new Map<string, string>();
const scriptSetupCache = new Map<string, string>();
const templateCache = new Map<string, string>();
const styleCache = new Map<string, string>();

// HMR metadata storage (exported for rebuildTrigger to access)
export const vueHmrMetadata = new Map<
	string,
	{ hmrId: string; changeType: VueChangeType }
>();
export const clearVueHmrCaches = () => {
	scriptCache.clear();
	scriptSetupCache.clear();
	templateCache.clear();
	styleCache.clear();
	vueHmrMetadata.clear();
};

export const detectVueChangeType = (
	filePath: string,
	descriptor: SFCDescriptor
) => {
	const prevScript = scriptCache.get(filePath);
	const prevScriptSetup = scriptSetupCache.get(filePath);
	const prevTemplate = templateCache.get(filePath);
	const prevStyle = styleCache.get(filePath);

	const currentScript = descriptor.script?.content ?? '';
	const currentScriptSetup = descriptor.scriptSetup?.content ?? '';
	const currentTemplate = descriptor.template?.content ?? '';
	// Serialize styles: include scoped flag and content for each style block
	// Uses ||| delimiter to detect changes to any block, additions, removals, or reordering
	const currentStyle = descriptor.styles
		.map((s) => `${s.scoped ? 'scoped:' : ''}${s.content}`)
		.join('|||');

	// Update caches with current values
	scriptCache.set(filePath, currentScript);
	scriptSetupCache.set(filePath, currentScriptSetup);
	templateCache.set(filePath, currentTemplate);
	styleCache.set(filePath, currentStyle);

	// First compile - no previous data
	if (prevScript === undefined && prevScriptSetup === undefined) {
		return 'full';
	}

	const scriptChanged = prevScript !== currentScript;
	const scriptSetupChanged = prevScriptSetup !== currentScriptSetup;
	const templateChanged = prevTemplate !== currentTemplate;
	const styleChanged = prevStyle !== currentStyle;

	// Priority order:
	// 1. Script changes → 'script' (requires reload)
	// 2. Template-only (no script, no style) → 'template-only' (rerender)
	// 3. Style-only (no script, no template) → 'style-only' (CSS hot-swap, state preserved)
	// 4. Template + style → 'template-only' (CSS swapped alongside rerender)

	// Script change: script or scriptSetup changed (may also include template/style)
	if (scriptChanged || scriptSetupChanged) {
		return 'script';
	}

	// Style-only change: only styles changed, no script or template
	if (styleChanged && !templateChanged) {
		return 'style-only';
	}

	// Template-only change: template changed (with or without styles), script unchanged
	if (templateChanged) {
		return 'template-only';
	}

	// No changes detected (shouldn't happen in practice)
	return 'full';
};
/* An `.mdx` file is compiled as the Vue component it is written as
 * (build/mdx.ts), so it is a component wherever a `.vue` file is. */
const isComponentPath = (path: string) =>
	path.endsWith('.vue') || path.endsWith('.mdx');

const componentStem = (path: string) =>
	basename(path).replace(/\.(?:vue|mdx)$/, '');

export const generateVueHmrId = (sourceFilePath: string, vueRootDir: string) =>
	relative(vueRootDir, sourceFilePath)
		.replace(/\\/g, '/')
		.replace(/\.(?:vue|mdx)$/, '');

/* A file route's compiled module keeps its place in the mirrored source
 * tree but takes the route's flat page name as its FILE name, so every
 * manifest key derivation — which reads the basename — sees a page name
 * instead of `[slug]`. Two routes called `[slug]` in different folders
 * would otherwise claim one key.
 *
 * Only the name changes, not the directory, which is what makes this safe:
 * the module's own relative imports (`./_parts/Card.vue`) resolve from the
 * same folder as before, and nothing imports a route page — it is an entry
 * point. Svelte flattens its routes into `pages/<name>` instead; Vue's
 * generated tree mirrors the source layout, so moving a route out of it
 * would break exactly those sibling imports. */
export const vueRouteAwareOutputPath = (
	outputDir: string,
	sourceFilePath: string
) => {
	const mirrored = vueModuleOutputPath(outputDir, sourceFilePath);
	const route = fileRouteFor(sourceFilePath);
	if (!route) return mirrored;

	return join(dirname(mirrored), `${route.name}.js`);
};

/* The specifier the page uses to import a layout: a relative path from
 * the page's own folder, so it resolves exactly like an import the author
 * wrote and the existing child-component walk picks it up. */
const layoutSpecifier = (pageSource: string, layoutSource: string) => {
	const specifier = relative(dirname(pageSource), layoutSource).replace(
		/\\/g,
		'/'
	);

	return specifier.startsWith('.') ? specifier : `./${specifier}`;
};

const importScanner = new Bun.Transpiler({ loader: 'ts' });

/* Fallback for source the scanner cannot parse. It must also see re-exports:
 * a regex that only matched `import` missed `export { x } from './y'`, so a
 * helper reached only through a re-export was never copied into the generated
 * tree, and every page above it failed with "Could not resolve". */
const IMPORT_PATTERNS = [
	/import\s+[\s\S]+?['"]([^'"]+)['"]/g,
	/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
	/\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g
];

const matchImports = (sourceCode: string) =>
	IMPORT_PATTERNS.flatMap((pattern) =>
		Array.from(sourceCode.matchAll(pattern), (match) => match[1])
	).filter((importPath): importPath is string => importPath !== undefined);

/** Every module a script depends on: imports, dynamic imports and re-exports. */
const extractImports = (sourceCode: string) => {
	let found: string[];
	try {
		found = importScanner.scanImports(sourceCode).map(({ path }) => path);
	} catch {
		found = matchImports(sourceCode);
	}

	return Array.from(new Set(found));
};

// Resolve a relative .ts helper import to an actual file path. Mirrors
// node's resolution: if `<dir>/<helper>.ts` doesn't exist, try
// `<dir>/<helper>/index.ts` so callers can import a directory module.
const resolveHelperTsPath = (sourceDir: string, helper: string) => {
	if (helper.endsWith('.ts')) return resolve(sourceDir, helper);
	const direct = resolve(sourceDir, `${helper}.ts`);
	if (existsSync(direct)) return direct;
	const indexed = resolve(sourceDir, helper, 'index.ts');
	if (existsSync(indexed)) return indexed;

	return direct;
};

type VueCompiler = {
	parse: typeof ParseFn;
	compileScript: typeof CompileScriptFn;
	compileTemplate: typeof CompileTemplateFn;
	compileStyle: typeof CompileStyleFn;
	/** `@vue/compiler-sfc` version — part of the compile-cache key. */
	version?: string;
};

/** Runs the pure per-SFC compile (`compileVueSfc`) — on a build worker
 *  or inline; decided once per `compileVue` call (see `selectSfcRunner`). */
type SfcRunner = (input: VueSfcCompileInput) => Promise<VueSfcCompileOutput>;

/** Batches below the pool's threshold (a single HMR edit) compile on the
 *  main thread; a cold dev boot or `absolute build` fans the SFCs out
 *  across the worker pool. Jobs carry the source directory as affinity
 *  so a worker keeps seeing the same imported-type files. */
/* Helper batches: one job per worker rather than one per file, so a
 * few hundred helpers cost a handful of `postMessage` round trips. Small
 * batches (a single-component HMR edit) stay inline — the pool's own
 * `shouldUse` makes that call. */
const HELPER_JOB_MIN_BATCH = 24;

const runHelperEmit = async (files: TsHelperEmitInput['files']) => {
	if (files.length === 0) return;
	const pool = getBuildWorkerPool();
	const inline = !pool.shouldUse(files.length);
	if (inline) {
		const { emitTsHelpers } = await import('./emitTsHelpers');
		await emitTsHelpers({ files });

		return;
	}
	pool.warm('ts-helper-emit');
	const chunkSize = Math.max(
		HELPER_JOB_MIN_BATCH,
		Math.ceil(files.length / Math.max(1, pool.size))
	);
	const batches: TsHelperEmitInput['files'][] = [];
	for (let index = 0; index < files.length; index += chunkSize) {
		batches.push(files.slice(index, index + chunkSize));
	}
	await Promise.all(
		batches.map((batch) => pool.run('ts-helper-emit', { files: batch }))
	);
};

const selectSfcRunner = (entryCount: number) => {
	const pool = getBuildWorkerPool();
	const inline = !pool.shouldUse(entryCount);
	// Each worker's first job would otherwise pay the ~1s
	// `@vue/compiler-sfc` + `typescript` load; start that now so it
	// overlaps the main thread's own compiler load and entry scan.
	if (!inline) pool.warm('vue-sfc');
	const runSfc: SfcRunner = (input) =>
		pool.run('vue-sfc', input, {
			affinity: dirname(input.sourceFilePath),
			inline
		});

	return runSfc;
};

// addAutoRouterSetupApp moved to ./vueAutoRouterTransform — shared
// with the dev module server (src/dev/moduleServer.ts) so the auto
// router is present in every served version of a page module.

const fingerprintCache = new Map<string, string | null>();
const currentVueCompileFingerprint = (
	compiler: VueCompiler,
	outputDirs: { client: string; server: string; css: string },
	vueRootDir: string,
	stylePreprocessors: StylePreprocessorConfig | undefined
) => {
	const memoKey = JSON.stringify([
		outputDirs,
		vueRootDir,
		stylePreprocessors
	]);
	const memoised = fingerprintCache.get(memoKey);
	if (memoised !== undefined) return memoised;
	const fingerprint = vueCompileCacheFingerprint({
		compilerVersion: compiler.version,
		outputDirs,
		stylePreprocessors,
		vueRootDir
	});
	fingerprintCache.set(memoKey, fingerprint);

	return fingerprint;
};

const computeVueCompileCacheKey = (parts: {
	childResults: BuildResult[];
	contentHash: string;
	styleSources: string[];
	fingerprint: string | null;
	onBypass?: (reason: VueCompileCacheMissReason) => void;
	isEntryPoint: boolean;
	relativeWithoutExtension: string;
}) => {
	if (!vueCompileCacheEnabled()) {
		parts.onBypass?.('cache-disabled');

		return undefined;
	}
	if (!parts.fingerprint) {
		parts.onBypass?.('fingerprint-unavailable');

		return undefined;
	}
	const childKeys = parts.childResults.map((child) => child.cacheKey);
	if (childKeys.some((key) => !key)) {
		parts.onBypass?.('uncacheable-child');

		return undefined;
	}

	return hashParts([
		parts.fingerprint,
		parts.relativeWithoutExtension,
		parts.isEntryPoint ? 'entry' : 'child',
		parts.contentHash,
		JSON.stringify(parts.styleSources),
		...childKeys.filter((key): key is string => Boolean(key))
	]);
};

/** Re-create the on-disk intermediates for a cache hit. The entry CSS
 *  file is `cssCodes` joined exactly as the compile path writes it. */
const materialiseVueCompileCacheEntry = async (
	entry: VueCompileCacheEntry,
	cacheKey: string,
	isEntryPoint: boolean,
	outputDirs: { client: string; server: string; css: string },
	fileBaseName: string
): Promise<BuildResult> => {
	const { result } = entry;
	const cssOutputFile =
		isEntryPoint && result.cssCodes.length > 0
			? join(outputDirs.css, `${toKebab(fileBaseName)}-compiled.css`)
			: null;
	trackWrite(
		writeVueOutputs({
			clientCode: entry.clientCode,
			clientPath: result.clientPath,
			css: cssOutputFile
				? { code: result.cssCodes.join('\n'), path: cssOutputFile }
				: null,
			serverCode: entry.serverCode,
			serverPath: result.serverPath
		})
	);

	return { ...result, cacheKey };
};

/** Per-`compileVue` memo: a settled `BuildResult`, or the in-flight
 *  compile of a component that several parents import. Without the
 *  in-flight entry every parent that reaches a shared child before the
 *  first compile finishes starts its own (identical) compile — on a
 *  400-SFC app that was ~3x the necessary work. */
type CompileMemo = Map<string, BuildResult | Promise<BuildResult>>;

/** Output and compile-cache writes in flight. A component's result
 *  (paths, CSS) is known before its files hit disk, so the writes are
 *  started and tracked rather than awaited on the spot — otherwise every
 *  child → parent hand-off waits several filesystem round trips while the
 *  worker pool sits idle. `compileVue` drains the set before returning,
 *  so nothing downstream (bundling, the next process's cache) ever
 *  observes a partial write. */
const pendingWrites = new Set<Promise<void>>();
const trackWrite = (writeOperation: Promise<void>) => {
	const tracked = writeOperation.finally(() => pendingWrites.delete(tracked));
	pendingWrites.add(tracked);
};

type VueOutputFiles = {
	clientCode: string;
	clientPath: string;
	/** Entry CSS file — `null` for child components. */
	css: { code: string; path: string } | null;
	serverCode: string;
	serverPath: string;
};

const writeVueOutputs = async ({
	clientCode,
	clientPath,
	css,
	serverCode,
	serverPath
}: VueOutputFiles) => {
	await Promise.all([
		mkdir(dirname(clientPath), { recursive: true }),
		mkdir(dirname(serverPath), { recursive: true }),
		...(css ? [mkdir(dirname(css.path), { recursive: true })] : [])
	]);
	await Promise.all([
		write(clientPath, clientCode),
		write(serverPath, serverCode),
		...(css ? [write(css.path, css.code)] : [])
	]);
};

/* `ABSOLUTE_DEV_PROFILE=1` breakdown of one `compileVue` call: how many
 * SFCs the pass touched, how many came back from the restart-surviving
 * cache, and where the wall time went. The counters are always updated
 * (the adds are noise next to the work they measure); only the printing
 * is gated. */
type VueCompileProfile = {
	cacheMissReasons: Partial<Record<VueCompileCacheMissReason, number>>;
	cacheWriteFailures: Record<string, number>;
	files: number;
	memoHits: number;
	diskHits: number;
	compiles: number;
	readMs: number;
	parseMs: number;
	keyMs: number;
	styleValidationMs: number;
	materialiseMs: number;
	sfcMs: number;
	/** Sequential stages of `compileVue` itself. Unlike the buckets above
	 *  (awaited operations that overlap), these partition the phase's wall
	 *  clock, so they add up to the reported total. */
	stageCompilerMs: number;
	stageExpandMs: number;
	stagePagesMs: number;
	stageHelperScanMs: number;
	stageHelperEmitMs: number;
	stageFlushMs: number;
	helpers: number;
};

const EMPTY_VUE_COMPILE_PROFILE: VueCompileProfile = {
	cacheMissReasons: {},
	cacheWriteFailures: {},
	compiles: 0,
	diskHits: 0,
	files: 0,
	helpers: 0,
	keyMs: 0,
	materialiseMs: 0,
	memoHits: 0,
	parseMs: 0,
	readMs: 0,
	sfcMs: 0,
	stageCompilerMs: 0,
	stageExpandMs: 0,
	stageFlushMs: 0,
	stageHelperEmitMs: 0,
	stageHelperScanMs: 0,
	stagePagesMs: 0,
	styleValidationMs: 0
};

let vueCompileProfile: VueCompileProfile = {
	...EMPTY_VUE_COMPILE_PROFILE,
	cacheMissReasons: {},
	cacheWriteFailures: {}
};

const recordVueCacheMiss = (reason: VueCompileCacheMissReason) => {
	vueCompileProfile.cacheMissReasons[reason] =
		(vueCompileProfile.cacheMissReasons[reason] ?? 0) + 1;
};
const recordVueCacheWriteFailure = (code: string) => {
	vueCompileProfile.cacheWriteFailures[code] =
		(vueCompileProfile.cacheWriteFailures[code] ?? 0) + 1;
};

const timed = async <Value>(
	bucket: Exclude<
		keyof VueCompileProfile,
		'cacheMissReasons' | 'cacheWriteFailures'
	>,
	operation: () => Promise<Value>
) => {
	const startedAt = performance.now();
	const value = await operation();
	vueCompileProfile[bucket] += performance.now() - startedAt;

	return value;
};

const timedSync = <Value>(
	bucket: Exclude<
		keyof VueCompileProfile,
		'cacheMissReasons' | 'cacheWriteFailures'
	>,
	operation: () => Value
) => {
	const startedAt = performance.now();
	const value = operation();
	vueCompileProfile[bucket] += performance.now() - startedAt;

	return value;
};

const compileVueFile = async (
	sourceFilePath: string,
	outputDirs: { client: string; server: string; css: string },
	cacheMap: CompileMemo,
	isEntryPoint: boolean,
	vueRootDir: string,
	compiler: VueCompiler,
	runSfc: SfcRunner,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const memoised = cacheMap.get(sourceFilePath);
	if (memoised) {
		vueCompileProfile.memoHits += 1;

		return memoised;
	}
	const compilation = compileVueFileUncached(
		sourceFilePath,
		outputDirs,
		cacheMap,
		isEntryPoint,
		vueRootDir,
		compiler,
		runSfc,
		stylePreprocessors
	);
	cacheMap.set(sourceFilePath, compilation);
	try {
		return await compilation;
	} catch (error) {
		cacheMap.delete(sourceFilePath);
		throw error;
	}
};

const compileVueFileUncached = async (
	sourceFilePath: string,
	outputDirs: { client: string; server: string; css: string },
	cacheMap: CompileMemo,
	isEntryPoint: boolean,
	vueRootDir: string,
	compiler: VueCompiler,
	runSfc: SfcRunner,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const fileBaseName = componentStem(sourceFilePath);
	const componentId = toKebab(fileBaseName);

	vueCompileProfile.files += 1;
	/* A layout's own islands get a derived `persist` key, so they keep
	 * running across the routes under it (build/layoutIslandPersist.ts). */
	const rawSourceContent = withLayoutIslandPersist(
		await timed('readMs', async () => {
			const text = await file(sourceFilePath).text();

			return sourceFilePath.endsWith('.mdx')
				? mdxSource(sourceFilePath, text, 'vue')
				: text;
		}),
		sourceFilePath,
		'vue'
	);
	/* A file route's layouts wrap its template in the SOURCE, before
	 * anything else reads it: one compiled module carries the whole tree,
	 * so the server and the client cannot disagree about the order. The
	 * content hash below is taken from the transformed source, so the
	 * persistent cache keys on what was actually compiled. */
	const layouts = fileRouteFor(sourceFilePath)?.layouts ?? [];
	const withLayouts =
		layouts.length > 0
			? (wrapVueRouteLayouts(rawSourceContent, {
					specifiers: layouts.map((layout) =>
						layoutSpecifier(sourceFilePath, layout)
					)
				}) ?? rawSourceContent)
			: rawSourceContent;
	// Pages exporting `routes` get an auto-synthesized setupApp that owns
	// the vue-router lifecycle, using the page bundle's own vue-router
	// instance (avoids dual-instance provide/inject mismatches).
	const sourceContent = isEntryPoint
		? addAutoRouterSetupApp(withLayouts)
		: withLayouts;

	const contentHash = Bun.hash(sourceContent).toString(BASE_36_RADIX);
	const { descriptor } = timedSync('parseMs', () =>
		compiler.parse(sourceContent, {
			filename: sourceFilePath
		})
	);

	// `export const routes = defineRoutes([...])` declarations live in the
	// module-level `<script>` block. Parse them so core/build.ts can emit
	// the per-route CSS side manifest (see ParsedVueSpaRoute).
	const spaRoutes = isEntryPoint
		? parseVueSpaRoutes(descriptor.script?.content ?? '')
		: [];

	// Generate HMR ID and detect change type
	const hmrId = generateVueHmrId(sourceFilePath, vueRootDir);
	const changeType = detectVueChangeType(sourceFilePath, descriptor);

	// Store HMR metadata for rebuildTrigger to access
	vueHmrMetadata.set(sourceFilePath, { changeType, hmrId });

	const scriptSource =
		descriptor.scriptSetup?.content ?? descriptor.script?.content ?? '';

	// SFCs may declare BOTH `<script>` (module-level — exports like `routes`
	// or `setupApp`) and `<script setup>` (component-scoped). Both can pull
	// in further .vue components or helpers that need to be in the build
	// graph, so collect imports from both blocks even though only setupApp
	// is what runs at component creation time.
	const moduleScriptSource =
		descriptor.script?.content && descriptor.scriptSetup
			? descriptor.script.content
			: '';
	const importPaths = [
		...extractImports(scriptSource),
		...extractImports(moduleScriptSource)
	];

	// Resolve bare module imports that point to .vue files
	const resolvedPackageVueImports = new Map<string, string>();
	const bareImports = importPaths.filter(
		(p) => !p.startsWith('.') && !p.startsWith('/')
	);
	for (const importPath of bareImports) {
		const resolved = resolvePackageImport(importPath);
		if (!resolved?.endsWith('.vue')) continue;
		resolvedPackageVueImports.set(importPath, resolved);
	}

	const childComponentPaths = importPaths.filter(
		(path) => path.startsWith('.') && isComponentPath(path)
	);
	const packageComponentPaths = Array.from(
		resolvedPackageVueImports.entries()
	);
	// Helper modules are TS/JS imports that need to be transpiled and copied
	// alongside the component (e.g. shared utilities). Style imports including
	// CSS modules (.module.scss / .module.less / .module.styl / .module.css)
	// are handled by the bun-side style preprocessor plugin and must not be
	// treated as TS helpers — otherwise we'd try to read the source as a `.ts`
	// file and crash at build time.
	// An image, font or other file is loaded by Bun from its source path
	// (build/assetImports.ts), never compiled.
	const helperModulePaths = importPaths.filter(
		(path) =>
			path.startsWith('.') &&
			!isComponentPath(path) &&
			!isStylePath(path) &&
			!isAssetImport(path, dirname(sourceFilePath))
	);

	// Record JS → CSS-module imports for HMR dep tracking. When a Vue
	// component imports a `.module.scss`, an edit to that style file
	// has to invalidate the importing component's bundle so the new
	// hashed class names land in the served output.
	const stylePathsImported = importPaths
		.filter(
			(path) =>
				(path.startsWith('.') || isAbsolute(path)) && isStylePath(path)
		)
		.map((path) =>
			isAbsolute(path) ? path : resolve(dirname(sourceFilePath), path)
		);
	for (const stylePath of stylePathsImported) {
		addStyleImporter(sourceFilePath, stylePath);
	}

	const childBuildResults: BuildResult[] = await Promise.all([
		...childComponentPaths.map((relativeChildPath) =>
			compileVueFile(
				resolve(dirname(sourceFilePath), relativeChildPath),
				outputDirs,
				cacheMap,
				false,
				vueRootDir,
				compiler,
				runSfc,
				stylePreprocessors
			)
		),
		...packageComponentPaths.map(([, absolutePath]) =>
			compileVueFile(
				absolutePath,
				outputDirs,
				cacheMap,
				false,
				vueRootDir,
				compiler,
				runSfc,
				stylePreprocessors
			)
		)
	]);

	// Resolve styles before cache lookup: the exact consumed CSS is part
	// of the key, including nested imports and preprocessor resolution.
	// Preprocessor `<style lang>` blocks compile here, not on a worker:
	// `compileStyleSource` records the partials it read on the dev
	// server's style dependency graph, and its config may hold functions
	// (custom sass importers) that cannot cross a thread boundary.
	const styleValidationStartedAt = performance.now();
	const styleSources = await Promise.all(
		descriptor.styles.map(async (styleBlock) =>
			inlineCssImports(
				await (styleBlock.lang
					? compileStyleSource(
							sourceFilePath,
							styleBlock.content,
							styleBlock.lang,
							stylePreprocessors
						)
					: Promise.resolve(styleBlock.content)),
				sourceFilePath,
				new Set(),
				(path) => addStyleImporter(sourceFilePath, path)
			)
		)
	);

	vueCompileProfile.styleValidationMs +=
		performance.now() - styleValidationStartedAt;

	// Restart-surviving cache lookup. Runs AFTER the child recursion so the
	// key can fold in every child's key — a child edit invalidates all of
	// its ancestors, exactly like a fresh compile would re-emit them. All
	// in-memory side effects (HMR metadata, style importers) were already
	// applied above, so a hit only has to re-materialise the outputs.
	const cacheKeyStartedAt = performance.now();
	const cacheKey = computeVueCompileCacheKey({
		childResults: childBuildResults,
		contentHash,
		fingerprint: currentVueCompileFingerprint(
			compiler,
			outputDirs,
			vueRootDir,
			stylePreprocessors
		),
		isEntryPoint,
		onBypass: recordVueCacheMiss,
		relativeWithoutExtension: vueRouteAwareOutputPath(
			'',
			sourceFilePath
		).replace(/\.js$/, ''),
		styleSources
	});
	// Vue keeps the parsed type scope of every file it reads for
	// `defineProps<Imported>()` in module state and never drops it, so the
	// recompile below would resolve the type the file USED to declare: edit
	// a shared `types.ts` and the new prop never appears. The compile runs
	// here or on a build worker, and either may hold that stale scope, so
	// the paths travel with the job instead of being cleared here.
	const staleTypeDeps: string[] = [];
	const restored = cacheKey
		? readVueCompileCacheEntry(
				sourceFilePath,
				cacheKey,
				undefined,
				(stalePath) => staleTypeDeps.push(stalePath),
				recordVueCacheMiss
			)
		: undefined;
	vueCompileProfile.keyMs += performance.now() - cacheKeyStartedAt;
	if (cacheKey && restored) {
		vueCompileProfile.diskHits += 1;
		const result = await timed('materialiseMs', () =>
			materialiseVueCompileCacheEntry(
				restored,
				cacheKey,
				isEntryPoint,
				outputDirs,
				fileBaseName
			)
		);
		cacheMap.set(sourceFilePath, result);

		return result;
	}

	const clientOutputPath = vueRouteAwareOutputPath(
		outputDirs.client,
		sourceFilePath
	);
	const serverOutputPath = vueRouteAwareOutputPath(
		outputDirs.server,
		sourceFilePath
	);

	// Bare module .vue imports → compiled output paths. The package
	// children follow the relative children in `childBuildResults`.
	const packageImportRewrites: VueSfcCompileInput['packageImportRewrites'] =
		[];
	packageComponentPaths.forEach(([bareImport], index) => {
		const childResult =
			childBuildResults[childComponentPaths.length + index];
		if (!childResult) return;
		packageImportRewrites.push([
			bareImport,
			{ client: childResult.clientPath, server: childResult.serverPath }
		]);
	});

	vueCompileProfile.compiles += 1;
	const { clientOutput, localCss, serverOutput, typeDepHashes } = await timed(
		'sfcMs',
		() =>
			runSfc({
				clientOutputPath,
				componentId,
				hmrId,
				packageImportRewrites,
				serverOutputPath,
				sourceContent,
				sourceFilePath,
				staleTypeDeps,
				styleSources
			})
	);

	// Lazy route modules have their own CSS sidecars. Including them in the
	// shell makes every route pay for every other route's CSSOM at startup.
	// Keep imports also used statically (e.g. the shell renders the component).
	const routeImports = new Set(spaRoutes.map((route) => route.importPath));
	const staticImports = new Set(
		[scriptSource, moduleScriptSource].flatMap((source) => {
			try {
				return importScanner
					.scanImports(source)
					.filter((entry) => entry.kind !== 'dynamic-import')
					.map((entry) => entry.path);
			} catch {
				return extractImports(source);
			}
		})
	);
	const allCss = dedupeCssBlocks([
		...localCss,
		...childBuildResults.flatMap((result, index) => {
			const path = childComponentPaths[index];

			return path && routeImports.has(path) && !staticImports.has(path)
				? []
				: result.cssCodes;
		})
	]);

	const cssOutputFile =
		isEntryPoint && allCss.length
			? join(outputDirs.css, `${toKebab(fileBaseName)}-compiled.css`)
			: null;
	const cssOutputPaths = cssOutputFile ? [cssOutputFile] : [];
	trackWrite(
		writeVueOutputs({
			clientCode: clientOutput,
			clientPath: clientOutputPath,
			css: cssOutputFile
				? { code: allCss.join('\n'), path: cssOutputFile }
				: null,
			serverCode: serverOutput,
			serverPath: serverOutputPath
		})
	);

	const cacheableResult: VueCompileCacheEntry['result'] = {
		clientPath: clientOutputPath,
		cssCodes: allCss,
		cssPaths: cssOutputPaths,
		hmrId,
		serverPath: serverOutputPath,
		spaRoutes: spaRoutes.length > 0 ? spaRoutes : undefined,
		tsHelperPaths: [
			...helperModulePaths.map((helper) =>
				resolveHelperTsPath(dirname(sourceFilePath), helper)
			),
			...childBuildResults.flatMap((child) => child.tsHelperPaths)
		]
	};
	const result: BuildResult = { ...cacheableResult, cacheKey };

	cacheMap.set(sourceFilePath, result);
	if (cacheKey) {
		trackWrite(
			writeVueCompileCacheEntry(
				sourceFilePath,
				{
					clientCode: clientOutput,
					key: cacheKey,
					result: cacheableResult,
					serverCode: serverOutput,
					typeDeps: typeDepHashes
				},
				undefined,
				recordVueCacheWriteFailure
			)
		);
	}

	return result;
};

/* Development only: a hydration mismatch shown on the error overlay
 * rather than left as a console warning. Vue recovers from one by
 * replacing the server's nodes, so the page usually still looks right in
 * development while the cause ships: a teleport whose content the server
 * could not place, state read from `window` or storage during render, a
 * time or random value. In production Vue's own `logMismatchError` still
 * reaches the app's error reporting.
 *
 * Read from `console.warn` while the page hydrates, which is where a dev
 * build of Vue writes them, with the mismatching node itself as an
 * argument. The call is passed through untouched, so the console keeps
 * the live element to inspect; the overlay gets a description of it.
 * (`app.config.warnHandler` was the first attempt: Vue hands a handler the
 * message with every node already turned into "[object HTMLDivElement]",
 * and installing one stops Vue writing the warning to the console at all.)
 * Hydration is synchronous, so the watch ends when `mount` returns, in a
 * `finally` so a failed mount never leaves it installed. A page whose
 * `setupApp` installs its own `warnHandler` gets its warnings there
 * instead, as Vue intends. */
export const VUE_DEV_HYDRATION_UNWATCH = [
	'    console.warn = pageConsoleWarn;'
];
export const VUE_DEV_HYDRATION_WATCH = [
	'  const hydrationWarnings = [];',
	'  const pageConsoleWarn = console.warn;',
	'  const describeWarningPart = function (part) {',
	'    if (part && typeof part === "object" && part.nodeType === 1) {',
	'      const tag = String(part.tagName).toLowerCase();',
	'      const id = part.id ? "#" + part.id : "";',
	'      const classes = typeof part.className === "string" && part.className.trim() ? "." + part.className.trim().split(/\\s+/).join(".") : "";',
	'      return "<" + tag + id + classes + ">";',
	'    }',
	'    if (part && typeof part === "object" && part.nodeType === 8) return "<!--" + part.data + "-->";',
	'    if (part && typeof part === "object" && part.nodeType === 3) return JSON.stringify(part.data);',
	'    if (typeof part === "symbol") return part.toString();',
	'    if (part && typeof part === "object") { try { return JSON.stringify(part); } catch (error) { return String(part); } }',
	'    return String(part);',
	'  };',
	'  if (shouldHydrate) {',
	'    console.warn = function (...parts) {',
	'      if (typeof parts[0] === "string" && parts[0].startsWith("[Vue warn]: Hydration")) {',
	'        hydrationWarnings.push(parts.map(describeWarningPart).join(" ").replace(/^\\[Vue warn\\]: /, ""));',
	'      }',
	'      return pageConsoleWarn.apply(console, parts);',
	'    };',
	'  }'
];

const VUE_DEV_HYDRATION_REPORT = [
	'  if (hydrationWarnings.length > 0) {',
	'    window.dispatchEvent(new CustomEvent("absolute:dev-error", { detail: {',
	'      framework: "vue",',
	'      kind: "runtime",',
	"      message: \"Hydration mismatch: the browser's first render differs from the server's HTML, so Vue replaced the server's markup. Usually one of: reading window, document, localStorage or a cookie during render (move it into onMounted, or hand it over with transferState); a <Teleport> into an element of the page (teleport to body or #absolute-teleports); a time, random value or id that differs between the two renders.\",",
	'      stack: hydrationWarnings.slice(0, 5).join("\\n\\n")',
	'    } }));',
	'  }'
];

export const compileVue = async (
	entryPoints: string[],
	vueRootDir: string,
	isDev = false,
	stylePreprocessors?: StylePreprocessorConfig,
	ssrOnlyEntries?: ReadonlySet<string>
) => {
	const compileStartedAt = performance.now();
	vueCompileProfile = {
		...EMPTY_VUE_COMPILE_PROFILE,
		cacheMissReasons: {},
		cacheWriteFailures: {}
	};
	const runSfc = selectSfcRunner(entryPoints.length);
	const compilerLoadStartedAt = performance.now();
	const compiler: VueCompiler = await loadVueCompiler();
	const compilerLoadMs = performance.now() - compilerLoadStartedAt;
	vueCompileProfile.stageCompilerMs = compilerLoadMs;

	// Generated output lives at <projectRoot>/.absolutejs/generated/vue/.
	// See `src/utils/generatedDir.ts` for rationale (keeps `src/` clean).
	const generatedDir = getFrameworkGeneratedDir('vue');
	const clientOutputDir = join(generatedDir, 'client');
	const indexOutputDir = join(generatedDir, 'indexes');
	const serverOutputDir = join(generatedDir, 'server');
	const cssOutputDir = join(generatedDir, 'compiled');

	await Promise.all([
		mkdir(clientOutputDir, { recursive: true }),
		mkdir(indexOutputDir, { recursive: true }),
		mkdir(serverOutputDir, { recursive: true }),
		mkdir(cssOutputDir, { recursive: true })
	]);

	const buildCache: CompileMemo = new Map();
	const allTsHelperPaths = new Set<string>();

	// SPA entries lazily import sibling route pages (`component: () =>
	// import('./Child.vue')`), and their compiled intermediates reference the
	// children's intermediates (`./Child.js`) — so the children MUST compile
	// in the same pass. Full builds get this for free (every page is an
	// entry); the dev bundle rebuild passes only the changed subset, and
	// without this expansion bundling the shell fails with "Could not
	// resolve ./Child.js" and the served bundles silently stay stale.
	/* The route pages one entry lazily imports that exist on disk. */
	const routeChildrenOf = async (entryPath: string) => {
		const source = await file(entryPath)
			.text()
			.catch(() => null);
		if (source === null) return [];
		// The source as compiled: its router pages are lazy imports by
		// now (vue/splitRoutePages.ts), and those are its children.
		const { descriptor } = compiler.parse(addAutoRouterSetupApp(source), {
			filename: entryPath
		});

		return parseVueSpaRoutes(descriptor.script?.content ?? '')
			.map(({ importPath }) => resolve(dirname(entryPath), importPath))
			.filter((childPath) => existsSync(childPath));
	};
	/* One entry off the end of the queue at a time, its unseen children
	 * pushed back on: the order entries are discovered in is the order
	 * they compile in, so it is kept exactly. */
	const expandQueued = async (
		queue: string[],
		expanded: Set<string>
	): Promise<void> => {
		const entryPath = queue.pop();
		if (entryPath === undefined) return;
		const children = await routeChildrenOf(entryPath);
		children.forEach((childPath) => {
			if (expanded.has(childPath)) return;
			expanded.add(childPath);
			queue.push(childPath);
		});
		await expandQueued(queue, expanded);
	};
	const expandSpaRouteChildren = async (entries: string[]) => {
		const expanded = new Set(entries.map((entry) => resolve(entry)));
		await expandQueued([...expanded], expanded);

		return [...expanded];
	};
	let stageStartedAt = performance.now();
	const expandedEntryPoints = await expandSpaRouteChildren(entryPoints);
	vueCompileProfile.stageExpandMs = performance.now() - stageStartedAt;

	stageStartedAt = performance.now();

	const compiledPages = await Promise.all(
		expandedEntryPoints.map(async (entryPath) => {
			const resolvedEntryPath = resolve(entryPath);
			const result = await compileVueFile(
				resolvedEntryPath,
				{
					client: clientOutputDir,
					css: cssOutputDir,
					server: serverOutputDir
				},
				buildCache,
				true,
				vueRootDir,
				compiler,
				runSfc,
				stylePreprocessors
			);

			result.tsHelperPaths.forEach((path) => allTsHelperPaths.add(path));

			// SSR-only entries (flagged `client: 'none'` at registration
			// time, see `scanServerOnlyPages`) skip the per-page client
			// hydration index entirely — no `<script type="module">`
			// ships, no manifest entry, no bundler work for the client
			// path. The server bundle and per-page CSS still emit so the
			// SSR handler can render the page.
			if (ssrOnlyEntries?.has(resolvedEntryPath)) {
				return {
					clientPath: null,
					cssPaths: result.cssPaths,
					indexPath: null,
					serverPath: result.serverPath,
					sourcePath: resolvedEntryPath,
					spaRoutes: result.spaRoutes
				};
			}

			/* The index's name becomes the `<name>Index` manifest key, so a
			 * route's index is named after the route, like its page. */
			const entryBaseName =
				fileRouteFor(resolvedEntryPath)?.name ??
				componentStem(entryPath);
			const indexOutputFile = join(indexOutputDir, `${entryBaseName}.js`);
			const clientOutputFile = result.clientPath;

			await mkdir(dirname(indexOutputFile), { recursive: true });
			const vueHmrImports = isDev
				? [
						`window.__HMR_FRAMEWORK__ = "vue";`,
						`import "${hmrClientPath}";`
					]
				: [];
			// `navigation: true` installs the layer from here rather than
			// from every page component (build/navigationAutoEnable.ts).
			await write(
				indexOutputFile,
				withNavigationAutoEnable(
					[
						...vueHmrImports,
						`import Comp, * as PageModule from "${relative(dirname(indexOutputFile), clientOutputFile).replace(/\\/g, '/')}";`,
						'import { createSSRApp, createApp } from "vue";',
						'import { prepareBrowserTranslationHydration } from "@absolutejs/absolute/vue";',
						'',
						'// HMR State Preservation: Check for preserved state from HMR',
						'let preservedState = (typeof window !== "undefined" && window.__HMR_PRESERVED_STATE__) ? window.__HMR_PRESERVED_STATE__ : {};',
						'',
						'// Fallback: check sessionStorage if window state is empty (only during active HMR, not full page refresh)',
						'if (typeof window !== "undefined" && Object.keys(preservedState).length === 0 && sessionStorage.getItem("__HMR_ACTIVE__")) {',
						'  try {',
						'    const stored = sessionStorage.getItem("__VUE_HMR_STATE__");',
						'    if (stored) {',
						'      preservedState = JSON.parse(stored);',
						'      sessionStorage.removeItem("__VUE_HMR_STATE__");',
						'    }',
						'  } catch (e) {}',
						'}',
						'// Clean up stale HMR state on full page refresh',
						'if (typeof window !== "undefined" && !sessionStorage.getItem("__HMR_ACTIVE__")) {',
						'  sessionStorage.removeItem("__VUE_HMR_STATE__");',
						'}',
						'',
						'const initialProps = window.__INITIAL_PROPS__ ?? {};',
						'// Only merge preserved state keys that match declared props (avoids passing refs/components as attributes)',
						'const mergedProps = { ...initialProps };',
						'Object.keys(preservedState).forEach(function(key) {',
						'  if (key in initialProps) {',
						'    mergedProps[key] = preservedState[key];',
						'  }',
						'});',
						'',
						"// `setupApp` hook. Reflect.get hides the lookup from Bun's",
						"// static analyzer so non-SPA pages without it don't trigger",
						'// "always undefined" warnings. Pages that export `routes`',
						'// have their setupApp auto-synthesized at compile time by',
						'// compileVue (see addAutoRouterSetupApp below) — that wrapper',
						"// uses the page-bundle's own vue-router instance so",
						'// provide/inject symbols match between the router and the',
						"// page's `useRoute()` calls.",
						'const setupAppHook = Reflect.get(PageModule, "setupApp");',
						'const hasSpaRoutes = Array.isArray(Reflect.get(PageModule, "routes"));',
						'',
						'// During HMR, after SSR dirty, or for routed SPA shells, use',
						'// createApp (fresh mount) to avoid hydration attaching event',
						'// listeners to stale SSR nodes. The router still handles',
						'// client-side navigation after mount.',
						'const isHMR = typeof window !== "undefined" && sessionStorage.getItem("__HMR_ACTIVE__");',
						'const isSsrDirty = typeof window !== "undefined" && window.__SSR_DIRTY__;',
						'const isClientRender = typeof window !== "undefined" && window.__ABSOLUTE_PAGE_RENDER_MODE__ === "client";',
						/* `hasSpaRoutes` used to force a fresh mount here, and
						 * the server skipped rendering a routed page's body
						 * BECAUSE of that — the two were interlocked, and the
						 * stated cost of SSR-ing one (a wasted render, and
						 * every CSS entrance animation firing twice) followed
						 * from the fresh mount discarding the markup, not from
						 * the render itself. Hydrating instead reuses the
						 * server's markup, so the animation fires once and the
						 * render is not wasted. */
						'const shouldHydrate = typeof window === "undefined" ? false : !(isHMR || isSsrDirty || isClientRender);',
						'const app = shouldHydrate ? createSSRApp(Comp, mergedProps) : createApp(Comp, mergedProps);',
						'',
						'async function bootstrapApp() {',
						'  if (typeof setupAppHook === "function") {',
						'    const clientUrl = typeof window !== "undefined"',
						'      ? window.location.pathname + window.location.search',
						'      : "/";',
						'    await setupAppHook(app, {',
						'      basePath: window.__ABSOLUTE_BASE_PATH__ ?? "",',
						'      isServer: false,',
						/* The mirror of the server's `transferState`: the
						 * browser reads what the render handed over, so a
						 * store is restored BEFORE mount and never flashes
						 * its empty state. A no-op `transferState` keeps one
						 * isomorphic hook from having to branch. */
						'      restoredState: (key) => (typeof window === "undefined" ? undefined : (window.__ABSOLUTE_APP_STATE__ ?? {})[key]),',
						'      router: null,',
						'      setNotFound: () => {},',
						'      setRedirect: () => {},',
						'      transferState: () => {},',
						'      url: clientUrl',
						'    });',
						'  }',
						'  const restoreBrowserTranslation = shouldHydrate',
						'    ? prepareBrowserTranslationHydration(document.querySelector("#root"))',
						'    : () => undefined;',
						...(isDev
							? [
									// Vue may forward a setup failure to the app handler without rejecting
									// the module import. Observe once at the root, preserving propagation.
									'  app.mixin({ errorCaptured(error, instance, info) {',
									'    if (!this.$parent) window.dispatchEvent(new CustomEvent("absolute:vue-error", { detail: instance?.$?.type?.__hmrId }));',
									'  } });',
									...VUE_DEV_HYDRATION_WATCH
								]
							: []),
						'  try {',
						'    app.mount("#root");',
						'  } finally {',
						'    restoreBrowserTranslation();',
						...(isDev ? VUE_DEV_HYDRATION_UNWATCH : []),
						'  }',
						...(isDev ? VUE_DEV_HYDRATION_REPORT : []),
						'}',
						'const absolutePageReady = bootstrapApp();',
						'',
						'// Store app instance for HMR - used for manual component updates',
						'if (typeof window !== "undefined") {',
						'  window.__VUE_APP__ = app;',
						'  window.__ABSOLUTE_PAGE_READY__ = absolutePageReady;',
						'  window.__ABSOLUTE_PAGE_DISPOSE__ = async function() {',
						'    await absolutePageReady;',
						'    app.unmount();',
						'    window.__VUE_APP__ = undefined;',
						'    window.__ABSOLUTE_PAGE_UPDATE__ = undefined;',
						'  };',
						/* New props for the page that is already mounted
						 * (client/refreshInPlace.ts). Vue keeps a root
						 * component's props as a reactive object, so
						 * assigning into it re-renders what read them and
						 * leaves the component, and every ref it holds,
						 * alone. A prop the new data no longer has is
						 * cleared rather than left at its old value.
						 * `false` — refresh the whole page instead — when
						 * the page has not finished mounting. */
						'  window.__ABSOLUTE_PAGE_UPDATE__ = function(nextProps) {',
						'    const root = app._instance;',
						'    if (!root || !root.props) return false;',
						'    Object.keys(root.props).forEach(function(key) {',
						'      if (!(key in nextProps)) root.props[key] = undefined;',
						'    });',
						'    Object.keys(nextProps).forEach(function(key) {',
						'      if (key in root.props) root.props[key] = nextProps[key];',
						'    });',
						'    window.__INITIAL_PROPS__ = nextProps;',
						'    return true;',
						'  };',
						'  window.__ABSOLUTE_PAGE_UPDATE__.index = import.meta.url;',
						'}',
						'',
						'// Post-mount: Apply preserved state to reactive refs in component tree',
						'// This restores state that lives in refs (like count) rather than props',
						'if (typeof window !== "undefined" && Object.keys(preservedState).length > 0) {',
						'  requestAnimationFrame(function() {',
						'    if (window.__VUE_APP__ && window.__VUE_APP__._instance) {',
						'      applyPreservedState(window.__VUE_APP__._instance, preservedState);',
						'    }',
						'  });',
						'}',
						'',
						'function applyPreservedState(instance, state) {',
						'  // Apply to root component setupState',
						'  if (instance.setupState) {',
						'    Object.keys(state).forEach(function(key) {',
						'      const ref = instance.setupState[key];',
						'      if (ref && typeof ref === "object" && "value" in ref) {',
						'        ref.value = state[key];',
						'      }',
						'    });',
						'  }',
						'  // Also apply to child components',
						'  if (instance.subTree) {',
						'    walkAndApply(instance.subTree, state);',
						'  }',
						'}',
						'',
						'function walkAndApply(vnode, state) {',
						'  if (!vnode) return;',
						'  if (vnode.component && vnode.component.setupState) {',
						'    Object.keys(state).forEach(function(key) {',
						'      const ref = vnode.component.setupState[key];',
						'      if (ref && typeof ref === "object" && "value" in ref) {',
						'        ref.value = state[key];',
						'      }',
						'    });',
						'  }',
						'  if (vnode.children && Array.isArray(vnode.children)) {',
						'    vnode.children.forEach(function(child) { walkAndApply(child, state); });',
						'  }',
						'  if (vnode.component && vnode.component.subTree) {',
						'    walkAndApply(vnode.component.subTree, state);',
						'  }',
						'}',
						'',
						'// Clear preserved state after applying',
						'if (typeof window !== "undefined") {',
						'  window.__ABS_SLOT_HYDRATION_PENDING__ = shouldHydrate;',
						'  var releaseStreamingSlots = function() {',
						'    window.__ABS_SLOT_HYDRATION_PENDING__ = false;',
						'    if (typeof window.__ABS_SLOT_FLUSH__ === "function") {',
						'      window.__ABS_SLOT_FLUSH__();',
						'    }',
						'  };',
						'  if (shouldHydrate && typeof requestAnimationFrame === "function") {',
						'    requestAnimationFrame(function() {',
						'      requestAnimationFrame(releaseStreamingSlots);',
						'    });',
						'  } else if (typeof window.__ABS_SLOT_FLUSH__ === "function") {',
						'    window.__ABS_SLOT_FLUSH__();',
						'  } else if (typeof setTimeout === "function") {',
						'    setTimeout(releaseStreamingSlots, 0);',
						'  }',
						'}',
						'if (typeof window !== "undefined") {',
						'  window.__HMR_PRESERVED_STATE__ = undefined;',
						'}'
					].join('\n')
				)
			);

			return {
				clientPath: clientOutputFile,
				cssPaths: result.cssPaths,
				indexPath: indexOutputFile,
				serverPath: result.serverPath,
				sourcePath: resolvedEntryPath,
				spaRoutes: result.spaRoutes
			};
		})
	);

	vueCompileProfile.stagePagesMs = performance.now() - stageStartedAt;
	stageStartedAt = performance.now();

	// Recursively trace .ts helpers. Helpers can import other helpers
	// (e.g. `state/index.ts` re-exports `./auth`, `./profile`), and those
	// transitive dependencies need to be transpiled + copied too so their
	// relative `import "./auth"` resolves in the generated tree.
	// Breadth-first in waves: a helper graph is hundreds of files wide on
	// a real app and reading them one await at a time serialised hundreds
	// of filesystem round trips into the critical path.
	// Keep the edges for per-page styles. A component may itself import
	// the barrel that exports it, so follow each path only once.
	const dependencies = new Map<string, string[]>();
	const helperComponents = new Map<string, BuildResult>();
	const readDependencies = async (path: string) => {
		if (isComponentPath(path)) {
			const component = await compileVueFile(
				path,
				{
					client: clientOutputDir,
					css: cssOutputDir,
					server: serverOutputDir
				},
				buildCache,
				false,
				vueRootDir,
				compiler,
				runSfc,
				stylePreprocessors
			);
			helperComponents.set(path, component);

			return component.tsHelperPaths;
		}
		allTsHelperPaths.add(path);
		const source = await file(path)
			.text()
			.catch(() => null);
		if (!source) return [];

		return extractImports(source)
			.filter((dep) => dep.startsWith('.') && !isStylePath(dep))
			.map((dep) =>
				isComponentPath(dep)
					? resolve(dirname(path), dep)
					: resolveHelperTsPath(dirname(path), dep)
			)
			.filter((dep) => existsSync(dep));
	};
	const expandHelpers = async (
		frontier: readonly string[]
	): Promise<void> => {
		if (frontier.length === 0) return;
		const wave = await Promise.all(frontier.map(readDependencies));
		frontier.forEach((path, index) =>
			dependencies.set(path, wave[index] ?? [])
		);
		await expandHelpers([
			...new Set(wave.flat().filter((path) => !dependencies.has(path)))
		]);
	};
	await expandHelpers(Array.from(allTsHelperPaths));

	vueCompileProfile.stageHelperScanMs = performance.now() - stageStartedAt;
	vueCompileProfile.helpers = allTsHelperPaths.size;
	stageStartedAt = performance.now();

	// Transpile every helper into both generated trees. Pure per-file
	// work, so it fans out across the build worker pool exactly like the
	// SFC compiles do; `emitTsHelpers` is the same handler either way, so
	// the emitted bytes do not depend on which thread ran it.
	const helperFiles = Array.from(allTsHelperPaths).map((tsPath) => ({
		clientOutputPath: vueModuleOutputPath(clientOutputDir, tsPath),
		devVue: isDev,
		serverOutputPath: vueModuleOutputPath(serverOutputDir, tsPath),
		sourcePath: tsPath
	}));
	await runHelperEmit(helperFiles);

	vueCompileProfile.stageHelperEmitMs = performance.now() - stageStartedAt;
	stageStartedAt = performance.now();

	await Promise.all(pendingWrites);
	// Merge after pending writes so the entry's original CSS cannot
	// overwrite styles reached through helpers, including on cache hits.
	if (helperComponents.size > 0) {
		await Promise.all(
			compiledPages.map(async (page) => {
				const entry = await buildCache.get(page.sourcePath);
				if (!entry) return;
				const reachable = new Set(entry.tsHelperPaths);
				const extra: string[] = [];
				for (const path of reachable) {
					for (const dep of dependencies.get(path) ?? [])
						reachable.add(dep);
					const component = helperComponents.get(path);
					if (component) extra.push(...component.cssCodes);
				}
				if (!extra.length) return;
				const css = dedupeCssBlocks([...entry.cssCodes, ...extra]);
				if (css.length === entry.cssCodes.length) return;
				const name = toKebab(componentStem(page.sourcePath));
				const output = join(cssOutputDir, `${name}-compiled.css`);
				page.cssPaths = [output];
				await write(output, css.join('\n'));
			})
		);
	}

	vueCompileProfile.stageFlushMs = performance.now() - stageStartedAt;

	createBuildJournal(
		process.cwd(),
		/^(1|true|yes)$/i.test(process.env.ABSOLUTE_BUILD_TRACE ?? '')
	)({ event: 'vue-cache-summary', ...vueCompileProfile });
	if (devProfileEnabled) {
		const profile = vueCompileProfile;
		console.error(
			`[profile] compileVue ${entryPoints.length} entr${
				entryPoints.length === 1 ? 'y' : 'ies'
			} → ${profile.files} SFCs (${profile.diskHits} cache hits, ` +
				`${profile.compiles} compiled, ${profile.memoHits} memo hits) in ` +
				`${Math.round(performance.now() - compileStartedAt)}ms: ` +
				`compiler load ${Math.round(compilerLoadMs)}ms, ` +
				`read ${Math.round(profile.readMs)}ms, ` +
				`parse ${Math.round(profile.parseMs)}ms, ` +
				`key+cache read ${Math.round(profile.keyMs)}ms, ` +
				`style validation ${Math.round(profile.styleValidationMs)}ms, ` +
				`materialise ${Math.round(profile.materialiseMs)}ms, ` +
				`sfc compile ${Math.round(profile.sfcMs)}ms` +
				` | stages: compiler ${Math.round(profile.stageCompilerMs)}ms, ` +
				`expand ${Math.round(profile.stageExpandMs)}ms, ` +
				`pages ${Math.round(profile.stagePagesMs)}ms, ` +
				`helper scan ${Math.round(profile.stageHelperScanMs)}ms ` +
				`(${profile.helpers} helpers), ` +
				`helper emit ${Math.round(profile.stageHelperEmitMs)}ms, ` +
				`flush ${Math.round(profile.stageFlushMs)}ms`
		);
	}

	const isString = (value: string | null): value is string => value !== null;

	// Per-entry SPA route info keyed by the .vue source path. Consumed by
	// core/build.ts to emit per-route CSS side-manifests next to the SSR
	// JS, so the Vue page handler can inline the matched child route's
	// styles on first paint instead of waiting for the lazy JS chunk to
	// arrive.
	const vueSpaRoutesBySource = new Map<string, ParsedVueSpaRoute[]>();
	for (const page of compiledPages) {
		if (page.spaRoutes && page.spaRoutes.length > 0)
			vueSpaRoutesBySource.set(page.sourcePath, page.spaRoutes);
	}

	return {
		// Export HMR metadata from vueHmrMetadata map (populated during compilation)
		hmrMetadata: new Map(vueHmrMetadata),
		vueClientPaths: compiledPages
			.map((page) => page.clientPath)
			.filter(isString),
		vueCssPaths: compiledPages.flatMap((result) => result.cssPaths),
		// Each entry's compiled stylesheet(s), keyed by its resolved source
		// path: islands import theirs from the island entry.
		vueCssPathsBySource: new Map(
			compiledPages.map((page) => [page.sourcePath, page.cssPaths])
		),
		vueIndexPaths: compiledPages
			.map((page) => page.indexPath)
			.filter(isString),
		vueServerPaths: compiledPages.map((result) => result.serverPath),
		vueSpaRoutesBySource
	};
};
