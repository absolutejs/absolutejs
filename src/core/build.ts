import { attachFileGraph } from '../build/fileRouteGraph';
import {
	currentBuildWorkerStats,
	resolveBuildWorkerCount
} from '../build/workerPool';
import {
	createBuildJournal,
	createBuildLimiter,
	resolveBundlerConcurrency,
	settleBuildPasses
} from '../build/buildPerformance';
import { configureSvelteCompile } from '../build/svelteCompileSettings';
import { DEFAULT_PORT } from '../constants';
import { createConventionReactRuntimePlugin } from '../build/conventionReactRuntime';
import {
	resolveClientModules,
	writeClientModuleStubs
} from '../build/clientModules';
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import {
	basename,
	dirname,
	extname,
	join,
	relative,
	resolve,
	sep
} from 'node:path';
import { cwd, env } from 'node:process';
import { build as bunBuild, type BuildArtifact, Glob } from 'bun';
import { buildFonts } from '../build/fonts/buildFonts';
import { injectFontTags } from '../build/fonts/injectFontTags';
import { generateManifest } from '../build/generateManifest';
import { sharedEntryStyles } from '../build/sharedEntryStyles';
import { writeManifestKeysDeclaration } from '../build/manifestKeys';
import { writeRouteMapDeclaration } from '../build/routeMap';
import { verifyAngularCoreUniqueness } from '../build/verifyAngularCoreUniqueness';
import {
	collectIslandFrameworkSources,
	generateIslandEntryPoints,
	loadIslandRegistryBuildInfo
} from '../build/islandEntries';
import { generateReactIndexFiles } from '../build/generateReactIndexes';
import { createHTMLScriptHMRPlugin } from '../build/htmlScriptHMRPlugin';
import { transformStaticPagesWithIslands } from '../build/staticIslandPages';
import { ensureDeferredIslandKey } from './deferredIslandKey';
import { outputLogs } from '../build/outputLogs';
import { scanEntryPoints } from '../build/scanEntryPoints';
import { createStampedFileCache } from '../build/stampedFileCache';
import {
	isConventionFile,
	PAGE_PATTERNS,
	scanConventions
} from '../build/scanConventions';
import { routeMetadataWarnings } from '../build/routeMetadataWarnings';
import { generateRobots } from '../utils/generateRobots';
import { scanRouteFolderConventions } from '../build/routeFolderConventions';
import {
	productionStaticIgnorePatterns,
	RUNTIME_FILE_NAMES,
	SERVER_OUTPUTS_FILE
} from './serverOnlyStaticFiles';
import { expandHtmlIncludes } from '../build/htmlIncludes';
import { writeSpaSideManifests } from '../build/spaSideManifests';
import {
	buildServerBundleExternals,
	createDevServerExternalsPlugin
} from '../build/serverExternals';
import {
	findBootstrapOutputPath,
	writeDefaultIslandBootstrap,
	writeLivePagesEntry
} from '../build/islandBootstrap';
import {
	findIslandFrameworkDirectoryProblems,
	islandFrameworkDirectoryMessage
} from '../build/islandFrameworkDirectories';
import { copyClientRuntimeChunks } from '../build/islandRuntimeChunks';
import {
	injectNavigationScriptHtml,
	materializeNavigationScript,
	navigationAutoEnabled,
	setNavigationAutoEnable
} from '../build/navigationAutoEnable';
import {
	createClientProcessEnvPlugin,
	createServerOnlyPlugin,
	resolveClientProcessEnvMode
} from '../build/clientServerBoundary';
import {
	createMissingClientFrameworkPlugin,
	resolveMissingClientFrameworks
} from '../build/missingClientFrameworks';
import { createMissingReactRouterPlugin } from '../build/missingReactRouter';
import { ISLAND_BOOTSTRAP_MANIFEST_KEY } from './islandManifest';
import {
	auditLinks,
	unservedPathnames,
	deadLinkWarning
} from '../build/auditLinks';
import { fileRouteSitemapPages } from '../build/fileRouteSitemapPaths';
import { llmsPagesFrom } from '../build/llmsPages';
import { scanRouteRegistrations } from '../build/scanRouteRegistrations';
import {
	generateLlms,
	llmsListedPages,
	llmsTitle,
	type LlmsPage
} from '../utils/generateLlms';
import { withConfigI18n } from '../utils/sitemapI18n';
import {
	LLMS_FULL_MANIFEST,
	type LlmsFullManifest
} from '../utils/llmsFullManifest';
import type { LlmsConfig, LlmsFullConfig } from '../../types/llms';
import { generateSitemap } from '../utils/generateSitemap';
import type {
	ConventionsMap,
	FrameworkConventionEntry,
	FrameworkConventions,
	PageConventions
} from '../../types/conventions';
import { scanCssEntryPoints } from '../build/scanCssEntryPoints';
import {
	createStyleTransformConfig,
	createStylePreprocessorPlugin,
	isStylePath
} from '../build/stylePreprocessor';
import {
	compileTailwindConfig,
	computeFrameworkTailwindSources,
	isTailwindCandidate
} from '../build/compileTailwind';
import { disposeTailwindCompiler } from '../build/tailwindCompiler';
import { optimizeHtmlImages } from '../build/optimizeHtmlImages';
import { updateAssetPaths } from '../build/updateAssetPaths';
import { buildHMRClient } from '../dev/buildHMRClient';
import {
	rewriteClientOutputs,
	type ClientRewriteStats
} from '../build/rewriteClientOutputs';
import { writeBufferGlobal } from '../build/bufferGlobal';
import { buildForgivingMissingExports } from '../build/missingExports';
import { createAssetUrlPlugin, pruneAssets } from '../build/assetUrlPlugin';
import type { SvgComponentDirectories } from '../build/svgComponentModule';
import { maskLiterals } from '../build/maskLiterals';
import { sendTelemetryEvent } from '../cli/telemetryEvent';
import {
	getAngularServerVendorPaths,
	getAngularVendorPaths,
	getDevVendorPaths,
	getSvelteVendorPaths,
	getVueVendorPaths,
	setAngularServerVendorPaths,
	setAngularVendorPaths,
	setDevVendorPaths,
	setSvelteVendorPaths,
	setVueVendorPaths
} from './devVendorPaths';
import type {
	BuildConfig,
	BuildPassError,
	BunBuildConfigOverride,
	BunBuildPassConfig,
	BunBuildPassKey,
	DevPageEntry
} from '../../types/build';
import { toDevPageEntry } from '../dev/lazyPages';
import {
	fileRouteFor,
	fileRouteNamed,
	fileRouteRootOf,
	fileRoutesOf,
	isInFileRouteRoot,
	syncFileRoutes
} from '../build/fileRoutes';
import { createAngularLinkerPlugin } from '../build/angularLinkerPlugin';
import {
	configureReactCompiler,
	createReactCompilerPlugin
} from '../build/reactCompiler';
import { setAngularChangeDetection } from '../angular/zoneRuntime';
import {
	configureAngularLocalize,
	isAngularLocalizeEnabled,
	localizeAngularServerOutputs
} from '../angular/localize';
import { createBunStringRawUnicodePlugin } from '../build/bunStringRawUnicodePlugin';
import { createNextPackagesPlugin } from '../build/nextPackagesPlugin';
import { createReactShimAliasPlugin } from '../build/reactShimAliasPlugin';
import { createExternalAssetPlugin } from '../build/externalAssetPlugin';
import { createIslandRegistryDefinitionPlugin } from '../build/islandRegistryTransform';
import { createRoutePagesPlugin } from '../build/routePagesPlugin';
import { sourceLocationsEnabled } from '../dev/jsxSourceLocations';
import {
	collectVueHmrOutputPaths,
	injectVueComposableTracking,
	isSharedChunkPath,
	type VueComposableModuleIdOptions
} from '../build/injectVueComposableTracking';
import { createAngularHmrInjectionPlugin } from '../dev/angular/hmrInjectionPlugin';
import { cleanStaleOutputs } from '../utils/cleanStaleOutputs';
import { cleanup } from '../utils/cleanup';
import { devProfileEnabled } from '../utils/startupTimings';
import {
	resolveBrowserBuildMode,
	resolveBuildDevelopmentMode,
	resolveClientDefine,
	resolvePublicEnvDefine,
	resolveVueFeatureFlags
} from '../build/resolveBuildMode';
import { commonAncestor } from '../utils/commonAncestor';
import {
	getFrameworkGeneratedDir,
	getGeneratedRoot
} from '../utils/generatedDir';
import { withBuildDirectoryLock } from '../utils/buildDirectoryLock';
import { fontAssets } from '../utils/fontAssets';
import { logError, logWarn } from '../utils/logger';
import { normalizePath } from '../utils/normalizePath';
import { toKebab, toPascal } from '../utils/stringModifiers';
import { validateSafePath } from '../utils/validateSafePath';
import {
	setObservedSpaRoutes,
	setSpaRouteManifest
} from '../utils/spaRouteManifest';
import { isTestSourcePath } from '../utils/isTestSourcePath';
import { injectPwaBootstrapHtml, materializeAbsolutePwa } from '../build/pwa';
import {
	injectVitalsReporterHtml,
	isVitalsEnabled,
	materializeVitalsReporter
} from '../build/vitals';
import { writePrecompressedAssets } from './precompressed';

type BuildTraceEvent = {
	durationMs: number;
	metadata?: Record<string, unknown>;
	name: string;
	ok: boolean;
	startMs: number;
};

type BuildTracePhase = <T>(
	name: string,
	fn: () => Promise<T> | T,
	metadata?: Record<string, unknown>
) => Promise<T>;

const isBuildTraceEnabled = () => {
	const value = env.ABSOLUTE_BUILD_TRACE?.toLowerCase();

	return (
		devProfileEnabled ||
		value === '1' ||
		value === 'true' ||
		value === 'yes'
	);
};

const collectConventionSourceFiles = (
	entry: FrameworkConventionEntry | undefined
) => {
	if (!entry) return [];
	const files: string[] = [];
	if (entry.defaults?.error) files.push(entry.defaults.error);
	if (entry.defaults?.loading) files.push(entry.defaults.loading);
	if (entry.defaults?.notFound) files.push(entry.defaults.notFound);
	for (const page of Object.values(entry.pages ?? {})) {
		if (page.error) files.push(page.error);
		if (page.loading) files.push(page.loading);
	}
	// Route folders (build/routeFolderConventions.ts). One file is the
	// nearest for many routes, so it is listed once.
	for (const route of Object.values(entry.routes ?? {})) {
		if (route.error) files.push(route.error);
		if (route.notFound) files.push(route.notFound);
	}
	for (const folder of entry.folders ?? []) files.push(folder.notFound);
	for (const folder of entry.loadingFolders ?? []) files.push(folder.loading);

	return [...new Set(files)];
};

const updateConventionCompiledPaths = (
	entry: FrameworkConventionEntry | undefined,
	sourcePaths: string[],
	compiledPaths: string[]
) => {
	if (!entry || sourcePaths.length !== compiledPaths.length) return;
	const pathMap = new Map<string, string>();
	for (let idx = 0; idx < sourcePaths.length; idx++) {
		const src = sourcePaths[idx];
		const compiled = compiledPaths[idx];
		if (src && compiled) pathMap.set(src, compiled);
	}

	if (entry.defaults) {
		const errorPath = entry.defaults.error
			? pathMap.get(entry.defaults.error)
			: undefined;
		if (errorPath) entry.defaults.error = errorPath;

		const loadingPath = entry.defaults.loading
			? pathMap.get(entry.defaults.loading)
			: undefined;
		if (loadingPath) entry.defaults.loading = loadingPath;

		const notFoundPath = entry.defaults.notFound
			? pathMap.get(entry.defaults.notFound)
			: undefined;
		if (notFoundPath) entry.defaults.notFound = notFoundPath;
	}
	for (const page of Object.values(entry.pages ?? {})) {
		const errorPath = page.error ? pathMap.get(page.error) : undefined;
		if (errorPath) page.error = errorPath;

		const loadingPath = page.loading
			? pathMap.get(page.loading)
			: undefined;
		if (loadingPath) page.loading = loadingPath;
	}
	const compiled = (path: string) => pathMap.get(path) ?? path;
	for (const route of Object.values(entry.routes ?? {})) {
		if (route.error) route.error = compiled(route.error);
		if (route.notFound) route.notFound = compiled(route.notFound);
	}
	for (const folder of entry.folders ?? [])
		folder.notFound = compiled(folder.notFound);
	for (const folder of entry.loadingFolders ?? [])
		folder.loading = compiled(folder.loading);
};

type RouteConventionFramework =
	'angular' | 'html' | 'htmx' | 'react' | 'svelte' | 'vue';

/* Route folders' `error` and `not-found` files, added to a framework's
 * conventions as the build found them (build/routeFolderConventions.ts).
 * Source paths: the compile step below rewrites them. */
const addRouteFolderConventions = async (
	conventionsMap: ConventionsMap,
	framework: RouteConventionFramework
) => {
	const scanned = await scanRouteFolderConventions(framework);
	if (!scanned) return;
	const entry = conventionsMap[framework] ?? {};
	entry.routes = scanned.routes;
	entry.folders = scanned.folders;
	entry.loadingFolders = scanned.loadingFolders;
	conventionsMap[framework] = entry;
};

/* The same for an HTML or HTMX route folder, whose files are used as
 * written: copied into the build so the server can read them once the
 * source tree is gone, under a number each, because every folder's file
 * has the same name. Beside the `pages/` conventions, so that their
 * stylesheet and script URLs are rewritten with those. */
const addStaticRouteFolderConventions = async (
	conventionsMap: ConventionsMap,
	framework: 'html' | 'htmx',
	outDir: string
) => {
	await addRouteFolderConventions(conventionsMap, framework);
	const entry = conventionsMap[framework];
	const sources = collectConventionSourceFiles({
		folders: entry?.folders,
		loadingFolders: entry?.loadingFolders,
		routes: entry?.routes
	});
	if (sources.length === 0) return;
	mkdirSync(outDir, { recursive: true });
	const copies = sources.map((source, index) => {
		const dest = join(outDir, `route-${index}-${basename(source)}`);
		cpSync(source, dest, { force: true });

		return dest;
	});
	updateConventionCompiledPaths(
		{
			folders: entry?.folders,
			loadingFolders: entry?.loadingFolders,
			routes: entry?.routes
		},
		sources,
		copies
	);
};

/* Two frameworks' route folders may both hold a `not-found`, or a
 * `loading`, for one address — and an address belongs to neither: for
 * one that no route answers, or one being navigated to, there is
 * nothing to say which to show. A production build stops on it, as it
 * does on two files serving one path. */
const clashesOf = (
	conventionsMap: ConventionsMap,
	kind: 'loading' | 'not-found'
) => {
	const owners = new Map<string, Set<string>>();
	for (const [framework, entry] of Object.entries(conventionsMap)) {
		const folders =
			kind === 'loading' ? entry?.loadingFolders : entry?.folders;
		for (const { path } of folders ?? [])
			owners.set(path, (owners.get(path) ?? new Set()).add(framework));
	}

	return [...owners]
		.filter(([, frameworks]) => frameworks.size > 1)
		.map(
			([path, frameworks]) =>
				`${path}: ${[...frameworks].join(' and ')} route folders each have a ${kind} for this path, and an address under it could show either. Keep one.`
		);
};

const reportFolderNotFoundConflicts = (
	conventionsMap: ConventionsMap,
	isDev: boolean
) => {
	const problems = [
		...clashesOf(conventionsMap, 'not-found'),
		...clashesOf(conventionsMap, 'loading')
	];
	if (problems.length === 0) return;
	const message = `File routes:\n  ${problems.join('\n  ')}`;
	if (!isDev) throw new Error(message);
	logWarn(message);
};

/* Turn a failing pass's Bun logs into a specific, actionable message.
 * A bare Bun resolve failure (`Could not resolve: "./reset.css"`) omits
 * WHERE the reference lives, so we fold in the referrer file + the
 * unresolved specifier + line when Bun provides them. Also returns the
 * structured bits so callers can drive the dev error overlay. */
const summarizeBuildFailure = (
	logs: (BuildMessage | ResolveMessage)[],
	label: string
) => {
	const errLog = logs.find((log) => log.level === 'error') ?? logs[0];
	const baseMessage = errLog?.message ?? `${label} build failed`;

	// `specifier` only exists on ResolveMessage; `position.file` is the
	// referrer for both message kinds. Narrow via `in` — no assertion.
	const hasSpecifier =
		errLog !== undefined &&
		'specifier' in errLog &&
		typeof errLog.specifier === 'string' &&
		errLog.specifier.length > 0;
	const specifier = hasSpecifier ? errLog.specifier : undefined;
	const position = errLog?.position ?? undefined;
	const file = position?.file || undefined;
	const line = position?.line || undefined;
	const column = position?.column || undefined;

	const detailLines: string[] = [baseMessage];
	if (specifier) {
		detailLines.push(`  Unresolved reference: '${specifier}'`);
	}
	if (file) {
		detailLines.push(`  Referenced from: ${file}${line ? `:${line}` : ''}`);
	}

	return {
		column,
		file,
		line,
		message: detailLines.join('\n'),
		specifier
	};
};

// Bare React vendor specifiers that must never survive in a browser chunk —
// the browser can't resolve them ("Failed to resolve module specifier
// 'react/jsx-dev-runtime'") and the app never hydrates. Longest first so the
// alternation matches `react-dom/client` before `react-dom` before `react`.
const REACT_VENDOR_SPECIFIERS = [
	'react-dom/client',
	'react-refresh/runtime',
	'react/compiler-runtime',
	'react/jsx-dev-runtime',
	'react/jsx-runtime',
	'react-dom',
	'react'
];

// Bare React vendor specifiers present in a single browser chunk's text, as
// real imports (not text). Scans the MASKED source so specifiers appearing
// inside strings/templates/comments (React's dev error messages, rendered code
// samples) aren't mistaken for imports.
const findBareReactImports = (path: string, importRegex: RegExp) => {
	let content: string;
	try {
		content = readFileSync(path, 'utf-8');
	} catch {
		return [];
	}
	if (!content.includes('react')) return [];
	const { masked } = maskLiterals(content);
	const specs = [...masked.matchAll(importRegex)]
		.map((match) => match[1])
		.filter((spec): spec is string => Boolean(spec));

	return [...new Set(specs)];
};

/* Production guardrail: after every client rewrite, verify no emitted BROWSER
 * chunk still imports a bare React vendor specifier. A single un-vendored
 * specifier in one split/shared chunk (e.g. from a mask-tokenizer desync)
 * silently breaks hydration at runtime; failing the build makes that
 * impossible to ship. Not run for HMR/dev builds — those serve modules through
 * the dev server, not as static browser chunks. */
const verifyBrowserImportsVendored = (outputPaths: string[]) => {
	const alt = REACT_VENDOR_SPECIFIERS.map((spec) =>
		spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	).join('|');
	const importRegex = new RegExp(
		`(?:from|import|require)\\s*\\(?\\s*["'](${alt})["']`,
		'g'
	);
	const seenPaths = new Set<string>();
	const offenders: string[] = [];
	for (const path of outputPaths) {
		if (!path.endsWith('.js') || seenPaths.has(path)) continue;
		seenPaths.add(path);
		const specs = findBareReactImports(path, importRegex);
		if (specs.length > 0) offenders.push(`${path} → ${specs.join(', ')}`);
	}
	if (offenders.length === 0) return;
	throw new Error(
		`Build emitted browser chunk(s) with un-vendored bare React ` +
			`specifiers — these fail to resolve in the browser and break ` +
			`hydration:\n${offenders.map((o) => `  • ${o}`).join('\n')}`
	);
};

const buildPassError = (
	logs: (BuildMessage | ResolveMessage)[],
	pass: string,
	label: string,
	frameworkNames: string[],
	isIncremental: boolean | 0 | undefined
) => {
	const { column, file, line, message, specifier } = summarizeBuildFailure(
		logs,
		label
	);
	const err = new Error(message);
	Object.assign(err, { logs });
	sendTelemetryEvent('build:error', {
		frameworks: frameworkNames,
		incremental: Boolean(isIncremental),
		message,
		pass
	});
	logError(`${label} build failed`, err);

	return { column, file, label, line, logs, message, pass, specifier };
};

const extractBuildError = (
	logs: (BuildMessage | ResolveMessage)[],
	pass: string,
	label: string,
	frameworkNames: string[],
	isIncremental: boolean | 0 | undefined
) => {
	const passError = buildPassError(
		logs,
		pass,
		label,
		frameworkNames,
		isIncremental
	);
	/* Always a throw, never `exit(1)`.
	 *
	 * `build()` is public API (`@absolutejs/absolute/build`), and a library
	 * that ends the host process takes the decision away from whoever
	 * called it: a tool building several projects loses the rest of them,
	 * and an in-process caller cannot report the failure in its own terms.
	 * The three CLI callers — build, start and compile — already wrap this
	 * in a try/catch, so each of them now reaches its own error path for
	 * the first time; `exit(1)` was returning before they could.
	 *
	 * `buildPassError` above has already logged the failure and sent its
	 * telemetry, which is why the error carries `reported` — the CLI prints
	 * a summary rather than the whole thing twice. */
	const err = new Error(passError.message);
	Object.assign(err, { logs, reported: true });
	throw err;
};

/* Copies a static (HTML) convention entry's files into `outDir`, so the
 * production runtime can read them after the source tree is gone, and
 * returns the entry pointing at the copies. */
const materializeStaticConventions = (
	entry: FrameworkConventionEntry,
	outDir: string
) => {
	mkdirSync(outDir, { recursive: true });
	const copyFile = (path: string | undefined) => {
		if (!path) return undefined;
		const dest = join(outDir, basename(path));
		cpSync(path, dest, { force: true });

		return dest;
	};
	const copyPaths = <Shape extends FrameworkConventions | PageConventions>(
		paths: Shape
	) =>
		Object.fromEntries(
			Object.entries(paths).map(([kind, path]) => [kind, copyFile(path)])
		);
	const materialized: FrameworkConventionEntry = {};
	if (entry.defaults) materialized.defaults = copyPaths(entry.defaults);
	if (entry.pages) {
		materialized.pages = Object.fromEntries(
			Object.entries(entry.pages).map(([name, page]) => [
				name,
				copyPaths(page)
			])
		);
	}

	return materialized;
};

/* Expands <abs-include> in every copied page (see htmlIncludes.ts). Paths
 * resolve against the page's source location, where the partials are. */
const expandStaticPageIncludes = async (
	sourcePagesDir: string,
	outputPagesDir: string,
	// Same reason the manifest scan takes one: `*` does not cross a
	// directory separator, and a route tree is nested by design.
	pattern = '*.html'
) => {
	const pages = await scanEntryPoints(outputPagesDir, pattern);
	await Promise.all(
		pages.map(async (outputPage) => {
			const html = await Bun.file(outputPage).text();
			const expanded = expandHtmlIncludes(
				html,
				join(sourcePagesDir, relative(outputPagesDir, outputPage))
			);
			if (expanded.html !== html)
				await Bun.write(outputPage, expanded.html);
		})
	);
};

type ManifestKeyCollision = { key: string; next: string; previous: string };

const formatManifestKeyCollisions = (
	collisions: ManifestKeyCollision[],
	projectRoot: string
) =>
	collisions
		.map(({ key, next, previous }) => {
			const first = relative(projectRoot, previous);
			const second = relative(projectRoot, next);

			return `Manifest key "${key}" belongs to two pages: ${first} and ${second}. Pages are looked up by file name (asset(manifest, '${key}')), so each name must be unique across htmlDirectory, htmxDirectory and the other page directories. Rename one of them, for example ${basename(second)} to ${basename(second).replace(key, `${key}Page`)}, and update its route.`;
		})
		.join('\n');

const copyHtmxVendor = (htmxDir: string, htmxDestDir: string) => {
	mkdirSync(htmxDestDir, { recursive: true });
	const glob = new Glob('htmx*.min.js');
	for (const relPath of glob.scanSync({ cwd: htmxDir })) {
		const src = join(htmxDir, relPath);
		const dest = join(htmxDestDir, 'htmx.min.js');
		copyFileSync(src, dest);

		return;
	}
};

const tryReadPackageJson = async (path: string) => {
	try {
		return await Bun.file(path).json();
	} catch {
		return null;
	}
};

const resolveAbsoluteVersion = async () => {
	// The framework's own package.json cannot change under a running
	// process, and dev re-enters `build()` for every incremental rebuild
	// and every on-demand page build.
	if (globalThis.__absoluteVersion) return;
	const candidates = [
		resolve(import.meta.dir, '..', '..', 'package.json'),
		resolve(import.meta.dir, '..', 'package.json')
	];
	const resolveCandidate = async (remaining: string[]) => {
		const [candidate, ...rest] = remaining;
		if (!candidate) {
			return;
		}

		const pkg = await tryReadPackageJson(candidate);
		if (!pkg || pkg.name !== '@absolutejs/absolute') {
			await resolveCandidate(rest);

			return;
		}

		globalThis.__absoluteVersion = pkg.version;
	};

	await resolveCandidate(candidates);
};

/** Scan source directories for files referenced by new URL('./path', import.meta.url) */
const SKIP_DIRS = new Set([
	'build',
	'node_modules',
	'.absolutejs',
	'generated'
]);
const addWorkerPathIfExists = (
	file: string,
	relPath: string,
	workerPaths: Set<string>
) => {
	const absPath = resolve(file, '..', relPath);
	try {
		statSync(absPath);
		workerPaths.add(absPath);
	} catch {
		// Referenced file doesn't exist, skip
	}
};

/* The specifiers a single file references, in source order. Purely
 * content-derived, so it is safe to memoise on the file's stamp — the
 * existence check that turns a specifier into an emitted path is redone by
 * `scanWorkerReferences` on every pass, because a specifier's target can
 * appear or disappear without the referencing file changing at all. */
const extractWorkerSpecifiers = (file: string, patterns: RegExp[]) => {
	const content = readFileSync(file, 'utf-8');
	const specifiers: string[] = [];
	for (const pattern of patterns) {
		pattern.lastIndex = 0;
		let match;
		while ((match = pattern.exec(content)) !== null) {
			const [, relPath] = match;
			if (!relPath) continue;
			specifiers.push(relPath);
		}
	}

	return specifiers;
};

/* Dev opens pages on demand, so this whole-project walk runs once per page
 * open with an unchanged tree. Reuse each file's extracted specifiers while
 * its `(mtimeMs, size)` stamp holds; see `stampedFileCache.ts` for why the
 * stamp rather than the watcher's change stream. */
const workerSpecifierCache = createStampedFileCache<string[]>();

const scanWorkerReferencesInDir = async (
	dir: string,
	patterns: RegExp[],
	references: Array<[string, string]>,
	memoise: boolean
) => {
	const glob = new Glob('**/*.{ts,tsx,js,jsx,svelte,vue}');
	for await (const file of glob.scan({ absolute: true, cwd: dir })) {
		if (isTestSourcePath(file)) continue;
		// Skip build-generated directories
		const relToDir = file.slice(dir.length + 1);
		const [firstSegment] = relToDir.split('/');
		if (firstSegment && SKIP_DIRS.has(firstSegment)) continue;

		const specifiers = memoise
			? workerSpecifierCache.read(file, () =>
					extractWorkerSpecifiers(file, patterns)
				)
			: extractWorkerSpecifiers(file, patterns);
		for (const relPath of specifiers) references.push([file, relPath]);
	}
};

/** Files referenced by `new URL('./x', import.meta.url)` or
 *  `import.meta.resolve('./x')` anywhere under `dirs`.
 *
 *  `memoise` is set for dev builds only: it reuses the per-file extraction
 *  across the repeated on-demand page builds of one dev session. A
 *  production build scans once, so it opts out and pays no stat pass. */
export const scanWorkerReferences = async (dirs: string[], memoise = false) => {
	const urlPattern =
		/new\s+URL\(\s*["'](\.\.?\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
	const resolvePattern =
		/import\.meta\.resolve\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;
	const references: Array<[string, string]> = [];

	await Promise.all(
		dirs.map((dir) =>
			scanWorkerReferencesInDir(
				dir,
				[urlPattern, resolvePattern],
				references,
				memoise
			)
		)
	);
	if (memoise) workerSpecifierCache.endPass();

	const workerPaths = new Set<string>();
	for (const [file, relPath] of references) {
		addWorkerPathIfExists(file, relPath, workerPaths);
	}

	return [...workerPaths];
};

/* Prime the Angular fast-HMR fingerprint cache for every component `.ts`
 * under the Angular directory. Best-effort: if priming fails, the only
 * consequence is the pre-fix behaviour (the first edit per component
 * falls through to Tier 0). */
const primeAngularHmrFingerprints = async (angularDir: string) => {
	try {
		const { primeComponentFingerprint } =
			await import('../dev/angular/fastHmrCompiler');
		const { readdir } = await import('node:fs/promises');
		const walk = async (dir: string) => {
			const entries = await readdir(dir, { withFileTypes: true });
			const out: string[] = [];
			const directories: string[] = [];
			for (const entry of entries) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) {
					directories.push(full);
				} else if (
					entry.isFile() &&
					entry.name.endsWith('.ts') &&
					!entry.name.endsWith('.d.ts')
				) {
					out.push(full);
				}
			}
			const nestedFiles = await Promise.all(directories.map(walk));
			out.push(...nestedFiles.flat());

			return out;
		};
		const tsFiles = await walk(angularDir);
		await Promise.all(tsFiles.map(primeComponentFingerprint));
	} catch {
		/* best effort */
	}
};

const copyDevIndexes = async ({
	buildPath,
	reactIndexesPath,
	reactPagesPath,
	svelteDir,
	svelteEntries,
	sveltePagesPath,
	vueDir,
	vueEntries,
	vuePagesPath
}: {
	buildPath: string;
	reactIndexesPath: string | false | undefined;
	reactPagesPath: string | false | undefined;
	svelteDir: string | false | undefined;
	svelteEntries: string[];
	sveltePagesPath: string | false | undefined;
	vueDir: string | false | undefined;
	vueEntries: string[];
	vuePagesPath: string | false | undefined;
}) => {
	const { readdirSync: readDir } = await import('node:fs');
	const devIndexDir = join(buildPath, '_src_indexes');
	mkdirSync(devIndexDir, { recursive: true });

	if (reactIndexesPath && reactPagesPath) {
		copyReactDevIndexes(
			reactIndexesPath,
			reactPagesPath,
			devIndexDir,
			readDir
		);
	}

	if (svelteDir && sveltePagesPath) {
		copySvelteDevIndexes(
			svelteDir,
			sveltePagesPath,
			svelteEntries,
			devIndexDir
		);
	}

	if (vueDir && vuePagesPath) {
		copyVueDevIndexes(vueDir, vuePagesPath, vueEntries, devIndexDir);
	}
};

/* File routes: a route's React index imports its source by a relative path
 * from the indexes directory; served from `_src_indexes/` it needs the
 * module server's `/@src/` URL instead. */
const rewriteFileRouteImports = (content: string, indexesDir: string) =>
	content.replace(
		/from\s*'(\.{1,2}\/[^']+)'/g,
		(match, specifier: string) => {
			const target = resolve(indexesDir, specifier);
			if (!isInFileRouteRoot(target)) return match;

			return `from '/@src/${relative(process.cwd(), target).replace(/\\/g, '/')}'`;
		}
	);

/* `robots.txt`, from the `robots` config key, beside the sitemap it
 * points at. An app's own file in `publicDirectory` has already been
 * copied to the same place and is left there: a file someone wrote is
 * a decision, and the config key is a convenience. */
const writeRobotsFile = (
	robots: BuildConfig['robots'],
	baseUrl: string | undefined,
	buildPath: string,
	publicPath: string | false | undefined
) => {
	if (robots === undefined || robots === false) return;
	if (publicPath && existsSync(join(publicPath, 'robots.txt'))) {
		logWarn(
			`robots is set in the config, and ${join(publicPath, 'robots.txt')} exists. The file is served as it is; the config key is ignored. Remove one of them.`
		);

		return;
	}
	writeFileSync(
		join(buildPath, 'robots.txt'),
		generateRobots(robots, baseUrl)
	);
};

const LLMS_FULL_MAX_PAGES = 500;
const LLMS_FULL_REVALIDATE_SECONDS = 3600;

/* What the running server makes `llms-full.txt` from (core/llmsFull.ts):
 * the pages `llms.txt` lists, in its order. A build cannot write the
 * file itself, since most pages are rendered by the server. */
const writeLlmsFullManifest = (
	llms: LlmsConfig | true,
	pages: LlmsPage[],
	baseUrl: string | undefined,
	buildPath: string,
	publicPath: string | false | undefined
) => {
	const target = join(buildPath, LLMS_FULL_MANIFEST);
	const full = llms === true ? undefined : llms.full;
	if (llms === true || !full) {
		rmSync(target, { force: true });

		return;
	}
	if (publicPath && existsSync(join(publicPath, 'llms-full.txt'))) {
		logWarn(
			`llms.full is set in the config, and ${join(publicPath, 'llms-full.txt')} exists. The file is served as it is; the config key is ignored. Remove one of them.`
		);
		rmSync(target, { force: true });

		return;
	}
	const settings: LlmsFullConfig = full === true ? {} : full;
	const { main, optional } = llmsListedPages(llms, pages);
	const summary =
		llms.summary ?? pages.find((page) => page.path === '/')?.description;
	const manifest: LlmsFullManifest = {
		maxPages: settings.maxPages ?? LLMS_FULL_MAX_PAGES,
		pages: [...main, ...optional].map(({ path, url }) => ({ path, url })),
		revalidate: settings.revalidate ?? LLMS_FULL_REVALIDATE_SECONDS,
		...(summary === undefined ? {} : { summary }),
		title: llmsTitle(llms, pages, baseUrl) ?? 'Site'
	};
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, JSON.stringify(manifest));
};

/* `llms.txt`, from the `llms` config key, listing the pages the sitemap
 * lists. As with `robots.txt`, an app's own file in `publicDirectory`
 * is a decision and is left as it is. */
const writeLlmsFile = (
	llms: BuildConfig['llms'],
	pages: LlmsPage[],
	baseUrl: string | undefined,
	buildPath: string,
	publicPath: string | false | undefined
) => {
	if (llms === undefined || llms === false) return;
	if (publicPath && existsSync(join(publicPath, 'llms.txt'))) {
		logWarn(
			`llms is set in the config, and ${join(publicPath, 'llms.txt')} exists. The file is served as it is; the config key is ignored. Remove one of them.`
		);

		return;
	}
	if (llmsTitle(llms, pages, baseUrl) === undefined)
		logWarn(
			'llms.txt has no name for the site, so its heading is "Site". Set llms.title, give the home page a title in its metadata, or set sitemap.baseUrl.'
		);
	writeFileSync(
		join(buildPath, 'llms.txt'),
		generateLlms(llms, pages, baseUrl)
	);
	writeLlmsFullManifest(llms, pages, baseUrl, buildPath, publicPath);
};

/* Said once per page per process: a dev server rebuilds on every edit,
 * and the same line each time is noise. */
const warnedOfOwnTitle = new Set<string>();

const warnOfPagesWithOwnTitle = () =>
	routeMetadataWarnings()
		.filter((message) => !warnedOfOwnTitle.has(message))
		.forEach((message) => {
			warnedOfOwnTitle.add(message);
			logWarn(message);
		});

/* File routes: route files that do not map to a URL are skipped and
 * listed; a production build stops on them, a dev build carries on. */
const reportFileRouteProblems = (
	scan: { problems: string[] } | undefined,
	isDev: boolean
) => {
	if (!scan || scan.problems.length === 0) return;
	const message = `File routes:\n  ${scan.problems.join('\n  ')}`;
	if (!isDev) throw new Error(message);
	logWarn(message);
};

const copyReactDevIndexes = (
	reactIndexesPath: string,
	reactPagesPath: string,
	devIndexDir: string,
	readDir: (path: string) => string[]
) => {
	if (!existsSync(reactIndexesPath)) {
		return;
	}

	const indexFiles = readDir(reactIndexesPath).filter((file: string) =>
		file.endsWith('.tsx')
	);
	const pagesRel = relative(process.cwd(), resolve(reactPagesPath)).replace(
		/\\/g,
		'/'
	);

	for (const file of indexFiles) {
		let content = readFileSync(join(reactIndexesPath, file), 'utf-8');
		content = content.replace(
			/from\s*['"]([^'"]*\/pages\/([^'"]+))['"]/g,
			(_match, _fullPath, componentName) =>
				`from '/@src/${pagesRel}/${componentName}'`
		);
		content = rewriteFileRouteImports(content, reactIndexesPath);
		writeFileSync(join(devIndexDir, file), content);
	}
};

const copySvelteDevIndexes = (
	svelteDir: string,
	sveltePagesPath: string,
	svelteEntries: string[],
	devIndexDir: string
) => {
	const svelteIndexDir = join(getFrameworkGeneratedDir('svelte'), 'indexes');
	const sveltePageEntries = svelteEntries.filter(
		(file) =>
			resolve(file).startsWith(resolve(sveltePagesPath)) ||
			fileRouteFor(file) !== undefined
	);
	for (const entry of sveltePageEntries) {
		const name =
			fileRouteFor(entry)?.name ??
			basename(entry).replace(/\.svelte(\.(ts|js))?$/, '');
		const indexFile = join(svelteIndexDir, 'pages', `${name}.js`);
		if (!existsSync(indexFile)) continue;
		let content = readFileSync(indexFile, 'utf-8');
		const srcRel = relative(process.cwd(), resolve(entry)).replace(
			/\\/g,
			'/'
		);
		content = content.replace(
			/import\s+Component\s+from\s+['"]([^'"]+)['"]/,
			`import Component from "/@src/${srcRel}"`
		);
		writeFileSync(join(devIndexDir, `${name}.svelte.js`), content);
	}
};

const copyVueDevIndexes = (
	vueDir: string,
	vuePagesPath: string,
	vueEntries: string[],
	devIndexDir: string
) => {
	const vueIndexDir = join(getFrameworkGeneratedDir('vue'), 'indexes');
	/* Route files are entries too, and they live outside `pages/` — without
	 * them a Vue route served the boot-time index in dev rather than the
	 * module-server one, so an edit to it never hot-updated. */
	const vuePageEntries = vueEntries.filter(
		(file) =>
			resolve(file).startsWith(resolve(vuePagesPath)) ||
			fileRouteFor(file) !== undefined
	);
	for (const entry of vuePageEntries) {
		const name = fileRouteFor(entry)?.name ?? basename(entry, '.vue');
		const indexFile = join(vueIndexDir, `${name}.js`);
		if (!existsSync(indexFile)) continue;
		let content = readFileSync(indexFile, 'utf-8');
		const srcRel = relative(process.cwd(), resolve(entry)).replace(
			/\\/g,
			'/'
		);
		content = content.replace(
			/import\s+Comp(?:\s*,\s*\*\s+as\s+\w+)?\s+from\s+['"]([^'"]+)['"]/,
			(match) =>
				match.replace(/from\s+['"][^'"]+['"]/, `from "/@src/${srcRel}"`)
		);
		writeFileSync(join(devIndexDir, `${name}.vue.js`), content);
	}
};

const buildDevUrlFileMap = (
	urlReferencedFiles: string[],
	projectRoot: string
) => {
	const urlFileMap = new Map<string, string>();
	for (const srcPath of urlReferencedFiles) {
		const rel = relative(projectRoot, srcPath).replace(/\\/g, '/');
		const name = basename(srcPath);
		const mtime = Math.round(statSync(srcPath).mtimeMs);
		const url = `/@src/${rel}?v=${mtime}`;
		urlFileMap.set(name, url);
		// Also map .js variant for when Bun rewrites .ts → .js
		urlFileMap.set(name.replace(/\.tsx?$/, '.js'), url);
	}

	return urlFileMap;
};

const buildProdUrlFileMap = (
	urlReferencedFiles: string[],
	buildPath: string,
	nonReactClientOutputs: BuildArtifact[]
) => {
	const urlFileMap = new Map<string, string>();
	for (const srcPath of urlReferencedFiles) {
		const srcBase = basename(srcPath).replace(/\.[^.]+$/, '');
		const output = nonReactClientOutputs.find((artifact) =>
			basename(artifact.path).startsWith(`${srcBase}.`)
		);
		if (!output) continue;
		const url = `/${relative(buildPath, output.path).replace(/\\/g, '/')}`;
		urlFileMap.set(basename(srcPath), url);
		// Bun rewrites TypeScript URL targets to .js in browser output.
		urlFileMap.set(basename(srcPath).replace(/\.tsx?$/, '.js'), url);
	}

	return urlFileMap;
};

const buildUrlFileMap = (
	urlReferencedFiles: string[],
	hmr: boolean,
	projectRoot: string,
	buildPath: string,
	nonReactClientOutputs: BuildArtifact[]
) => {
	if (hmr) return buildDevUrlFileMap(urlReferencedFiles, projectRoot);

	return buildProdUrlFileMap(
		urlReferencedFiles,
		buildPath,
		nonReactClientOutputs
	);
};

const bunBuildPassKeys: BunBuildPassKey[] = [
	'server',
	'reactClient',
	'nonReactClient',
	'islandClient',
	'globalCss',
	'vueCss'
];
const bunBuildPassKeySet = new Set<string>(['default', ...bunBuildPassKeys]);
const reservedBunBuildConfigKeys = new Set<string>([
	'entrypoints',
	'outdir',
	'outfile',
	'root',
	'target',
	'format',
	'throw',
	'compile'
]);

/** Keys whose values are structurally required per pass and must not be
 *  overridable by user `bunBuildConfig`. `splitting` on the React-client
 *  pass is the canonical example: turning it off would inline React into
 *  every page bundle and break the React vendor pipeline that other code
 *  paths depend on. (Vendor passes — `buildAngularVendor`, `buildReactVendor`,
 *  etc. — don't go through `mergeBunBuildConfig` at all, so they're inherently
 *  locked.) */
const passLockedKeys: Partial<Record<BunBuildPassKey, Set<string>>> = {
	reactClient: new Set(['splitting'])
};

type BunBuildOptions = Parameters<typeof bunBuild>[0];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isBunBuildPassConfig = (
	config: BuildConfig['bunBuild']
): config is BunBuildPassConfig =>
	isObject(config) &&
	Object.keys(config).some((key) => bunBuildPassKeySet.has(key));

const sanitizeBunBuildOverride = (
	override: BunBuildConfigOverride | undefined,
	extraReservedKeys: Set<string> = new Set()
) => {
	if (!override) return {};
	const sanitized: BunBuildConfigOverride = { ...override };
	for (const key of reservedBunBuildConfigKeys) {
		Reflect.deleteProperty(sanitized, key);
	}
	for (const key of extraReservedKeys) {
		Reflect.deleteProperty(sanitized, key);
	}

	return sanitized;
};

export const resolveBunBuildOverride = (
	config: BuildConfig['bunBuild'],
	pass: BunBuildPassKey
) => {
	const locked = passLockedKeys[pass] ?? new Set<string>();
	if (!config) return {};
	if (!isBunBuildPassConfig(config)) {
		return sanitizeBunBuildOverride(config, locked);
	}

	return sanitizeBunBuildOverride(
		{
			...(config.default ?? {}),
			...(config[pass] ?? {})
		},
		locked
	);
};

/** Resolve the Bun `sourcemap` mode for CLIENT bundles from the `sourcemaps`
 *  config. Dev always uses inline maps (HMR / devtools); production emits
 *  external maps only when explicitly enabled — they're then chained back to
 *  source + moved to a private dir by `privatizeClientSourcemaps`. */
export const resolveClientSourcemap = (
	sourcemaps: BuildConfig['sourcemaps'],
	devMode: boolean
) => {
	if (devMode) return sourcemaps === false ? 'none' : 'inline';
	if (sourcemaps === 'external' || sourcemaps === true) return 'external';
	if (sourcemaps === 'inline') return 'inline';

	return 'none';
};

const dedupe = <T>(values: T[]) => [...new Set(values)];

export const mergeBunBuildConfig = (
	base: BunBuildOptions,
	override: BunBuildConfigOverride
) => {
	const sanitized = sanitizeBunBuildOverride(override);
	const merged: BunBuildOptions = {
		...base,
		...sanitized
	};

	const result: BunBuildOptions = {
		...merged,
		banner:
			[base.banner, sanitized.banner].filter(Boolean).join('\n') ||
			undefined,
		define:
			base.define || sanitized.define
				? {
						...(sanitized.define ?? {}),
						...(base.define ?? {})
					}
				: undefined,
		external: dedupe([
			...(base.external ?? []),
			...(sanitized.external ?? [])
		]),
		plugins: [
			createReactShimAliasPlugin(),
			createNextPackagesPlugin(),
			...(base.plugins ?? []),
			...(sanitized.plugins ?? [])
		]
	};

	return result;
};

const buildUnlocked = async ({
	buildDirectory = 'build',
	live,
	assetsDirectory,
	publicDirectory,
	islands,
	clientModules,
	reactDirectory,
	htmlDirectory,
	htmxDirectory,
	angular,
	react: reactSettings,
	svelte: svelteSettings,
	angularDirectory,
	emberDirectory,
	fonts,
	pwa,
	vitals,
	svelteDirectory,
	vueDirectory,
	stylesConfig,
	stylePreprocessors,
	postcss,
	browsers,
	autoprefixer,
	tailwind,
	bunBuild: bunBuildConfig,
	bundlerConcurrency: configuredBundlerConcurrency,
	compressionConcurrency,
	clientBoundary,
	navigation,
	options,
	incrementalFiles,
	i18n,
	llms,
	mode,
	robots,
	sitemap,
	sourcemaps,
	dev,
	fileRoutes,
	links,
	publicEnv
}: BuildConfig) => {
	const buildStart = performance.now();
	// `absolute build` and `absolute compile` explicitly request production.
	// Do not let a builder module first imported under NODE_ENV=development
	// silently turn those invocations into development bundles.
	const isDev = resolveBuildDevelopmentMode(mode, env.NODE_ENV);
	/* Set on every run from the config this build was given, so a dev
	 * rebuild or the next test in the same process overwrites it rather
	 * than inheriting it (build/navigationAutoEnable.ts). */
	setNavigationAutoEnable(navigation);
	const vueFeatureFlags = resolveVueFeatureFlags(isDev);
	// `publicEnv`: browser code's `process.env`, NODE_ENV included so the
	// object never hides the mode from React and friends.
	const publicEnvDefine = resolvePublicEnvDefine(publicEnv, env, {
		NODE_ENV: isDev ? 'development' : 'production'
	});
	const clientDefine = resolveClientDefine(isDev, publicEnvDefine);
	const clientDefineWithVue = resolveClientDefine(isDev, {
		...publicEnvDefine,
		...(vueDirectory ? vueFeatureFlags : {})
	});
	// Server (SSR) bundles inline packages like vue-router, whose ESM build
	// reads Vue's compile-time feature flags as free globals. Without these
	// a production page that exported `routes` threw
	// `__VUE_PROD_DEVTOOLS__ is not defined` on every request.
	const serverDefine = vueDirectory ? vueFeatureFlags : undefined;
	const projectRoot = cwd();
	// React Compiler for this build's browser passes (reactCompiler.ts).
	configureReactCompiler(reactSettings?.compiler, projectRoot);
	// Svelte's async mode for every component (svelteCompileSettings.ts).
	configureSvelteCompile(svelteSettings);
	// Dev-only: keep resolvable node_modules packages OUT of the Bun-target
	// (SSR) bundles — the dev server resolves them at runtime. Empty in
	// production so its bundles are byte-for-byte unchanged. See
	// src/build/serverExternals.ts.
	const devServerExternalsPlugins = isDev
		? [
				createDevServerExternalsPlugin({
					bundleDependencies: dev?.bundleServerDependencies,
					projectRoot
				})
			]
		: [];
	// react-router is an optional peer: without it, a react-router import
	// (including `react/router`'s own, behind `<UniversalRouter>`) fails the
	// build with install advice and the react-router-free `<Link>` instead
	// of a bare "Could not resolve" — see src/build/missingReactRouter.ts.
	const missingReactRouterPlugin =
		createMissingReactRouterPlugin(projectRoot);
	const missingReactRouterPlugins = missingReactRouterPlugin
		? [missingReactRouterPlugin]
		: [];
	const traceEnabled = isBuildTraceEnabled();
	const bundlerConcurrency = resolveBundlerConcurrency(
		configuredBundlerConcurrency
	);
	const limitBundler = createBuildLimiter(bundlerConcurrency);
	const journal = createBuildJournal(projectRoot, traceEnabled);
	journal({
		bundlerConcurrency,
		bunVersion: Bun.version,
		event: 'start',
		workers: resolveBuildWorkerCount()
	});
	const traceEvents: BuildTraceEvent[] = [];
	let traceFrameworkNames: string[] = [];
	const traceGlobal: typeof globalThis & {
		__absoluteBuildTracePhase?: BuildTracePhase;
	} = globalThis;
	const previousTracePhase = traceGlobal.__absoluteBuildTracePhase;
	const restoreTracePhase = () => {
		if (previousTracePhase) {
			traceGlobal.__absoluteBuildTracePhase = previousTracePhase;
		} else {
			delete traceGlobal.__absoluteBuildTracePhase;
		}
	};
	const tracePhase: BuildTracePhase = async <T>(
		name: string,
		runPhase: () => Promise<T> | T,
		metadata?: Record<string, unknown>
	) => {
		if (!traceEnabled) return runPhase();
		const phaseStart = performance.now();
		journal({ event: 'phase-start', name });
		try {
			const result = await runPhase();
			journal({ event: 'phase-end', name, ok: true });
			traceEvents.push({
				durationMs: performance.now() - phaseStart,
				metadata,
				name,
				ok: true,
				startMs: phaseStart - buildStart
			});

			return result;
		} catch (error) {
			journal({ event: 'phase-end', name, ok: false });
			traceEvents.push({
				durationMs: performance.now() - phaseStart,
				metadata: {
					...metadata,
					error:
						error instanceof Error ? error.message : String(error)
				},
				name,
				ok: false,
				startMs: phaseStart - buildStart
			});
			throw error;
		}
	};
	if (traceEnabled) {
		traceGlobal.__absoluteBuildTracePhase = tracePhase;
	}
	const writeBuildTrace = (buildPath: string) => {
		if (!traceEnabled) {
			restoreTracePhase();

			return;
		}
		const traceDir = join(buildPath, '.absolute-trace');
		const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
		mkdirSync(traceDir, { recursive: true });
		writeFileSync(
			join(traceDir, `build-trace-${timestamp}.json`),
			JSON.stringify(
				{
					events: traceEvents,
					frameworks: traceFrameworkNames,
					generatedAt: new Date().toISOString(),
					mode: mode ?? (isDev ? 'development' : 'production'),
					totalDurationMs: performance.now() - buildStart,
					version: 1
				},
				null,
				2
			)
		);
		restoreTracePhase();
	};

	await tracePhase('absolute/version', () => resolveAbsoluteVersion());
	// File routes: rescan the route folders and refresh the route module.
	const fileGraph = await tracePhase('file-routes/scan', async () => {
		const scan = syncFileRoutes({
			angularDirectory,
			fileRoutes,
			htmlDirectory,
			htmxDirectory,
			reactDirectory,
			svelteDirectory,
			vueDirectory
		});
		reportFileRouteProblems(scan, isDev);

		return isDev ? undefined : scan?.graph;
	});
	warnOfPagesWithOwnTitle();
	const isIncremental = incrementalFiles && incrementalFiles.length > 0;
	const styleTransformConfig = createStyleTransformConfig(
		stylePreprocessors,
		postcss,
		{ autoprefixer, browsers }
	);
	const stylePreprocessorPlugin =
		createStylePreprocessorPlugin(styleTransformConfig);

	// Normalize incrementalFiles for consistent cross-platform path checking
	const normalizedIncrementalFiles = incrementalFiles?.map(normalizePath);

	/* `throwOnError` no longer decides whether a failed build throws — it
	 * always does. What is left of it is escalation: the §3.4 Angular
	 * multi-instance guardrail is a warning by default and an error for a
	 * caller that asked for one. See `BuildOptions.throwOnError`. */
	const escalateWarnings = options?.throwOnError === true;
	const hmr = options?.injectHMR === true;
	const buildPath = validateSafePath(buildDirectory, projectRoot);
	const assetsPath =
		assetsDirectory && validateSafePath(assetsDirectory, projectRoot);
	const reactDir =
		reactDirectory && validateSafePath(reactDirectory, projectRoot);
	const htmlDir =
		htmlDirectory && validateSafePath(htmlDirectory, projectRoot);
	const htmxDir =
		htmxDirectory && validateSafePath(htmxDirectory, projectRoot);
	const svelteDir =
		svelteDirectory && validateSafePath(svelteDirectory, projectRoot);
	const vueDir = vueDirectory && validateSafePath(vueDirectory, projectRoot);
	const angularDir =
		angularDirectory && validateSafePath(angularDirectory, projectRoot);
	// Angular zone.js mode (opt-in): read by compileAngular for the
	// generated client indexes and async downleveling.
	setAngularChangeDetection(angular?.changeDetection);
	// Angular's `i18n` and `$localize`, translated per request: read by
	// the vendor build, the generated indexes and the server pass below.
	configureAngularLocalize(
		angular?.localize,
		projectRoot,
		i18n?.defaultLocale
	);
	const emberDir =
		emberDirectory && validateSafePath(emberDirectory, projectRoot);
	const islandBootstrapPath =
		islands?.bootstrap && validateSafePath(islands.bootstrap, projectRoot);
	const islandRegistryPath =
		islands?.registry && validateSafePath(islands.registry, projectRoot);
	const stylesPath =
		typeof stylesConfig === 'string' ? stylesConfig : stylesConfig?.path;
	const stylesIgnore =
		typeof stylesConfig === 'object' ? stylesConfig.ignore : undefined;
	const stylesDir = stylesPath && validateSafePath(stylesPath, projectRoot);
	// Which framework's component a `?component` SVG import becomes.
	const svgComponentDirectories: SvgComponentDirectories = {
		angular: angularDir || undefined,
		react: reactDir || undefined,
		svelte: svelteDir || undefined,
		vue: vueDir || undefined
	};

	const reactIndexesPath =
		reactDir && join(getFrameworkGeneratedDir('react'), 'indexes');
	const reactPagesPath = reactDir && join(reactDir, 'pages');
	const htmlPagesPath = htmlDir && join(htmlDir, 'pages');
	const htmlScriptsPath = htmlDir && join(htmlDir, 'scripts');
	const sveltePagesPath = svelteDir && join(svelteDir, 'pages');
	const vuePagesPath = vueDir && join(vueDir, 'pages');
	const htmxPagesPath = htmxDir && join(htmxDir, 'pages');
	const htmxScriptsPath = htmxDir && join(htmxDir, 'scripts');
	const angularPagesPath = angularDir && join(angularDir, 'pages');
	const emberPagesPath = emberDir && join(emberDir, 'pages');

	const frontends = [
		reactDir,
		htmlDir,
		htmxDir,
		svelteDir,
		vueDir,
		angularDir,
		emberDir
	].filter(Boolean);
	const isSingle = frontends.length === 1;

	const frameworkNames = [
		reactDir && 'react',
		htmlDir && 'html',
		htmxDir && 'htmx',
		svelteDir && 'svelte',
		vueDir && 'vue',
		angularDir && 'angular',
		emberDir && 'ember'
	].filter((name): name is string => Boolean(name));
	traceFrameworkNames = frameworkNames;
	sendTelemetryEvent('build:start', {
		framework: frameworkNames[0],
		frameworks: frameworkNames,
		mode: mode ?? (isDev ? 'development' : 'production'),
		pwa: Boolean(pwa),
		pwaSync: Boolean(pwa?.sync),
		tailwind: Boolean(tailwind)
	});

	// Generated intermediate files now live under
	// `<projectRoot>/.absolutejs/generated/<framework>/`, so the Bun.build
	// `root` for client bundling has to be the parent of those framework
	// dirs — the project's `.absolutejs/generated/` cache root. Strip math:
	//   entry: <projectRoot>/.absolutejs/generated/angular/pages/x.js
	//   root:  <projectRoot>/.absolutejs/generated
	//   → output: <buildPath>/angular/pages/x.<hash>.js
	// HTML/HTMX entries don't go through framework compilers; we keep their
	// source dir in the candidate list and fall back to a common ancestor
	// when both kinds are present.
	const generatedRoot = getGeneratedRoot(projectRoot);
	const sourceClientRoots = [
		htmlDir,
		htmxDir,
		islandBootstrapPath && dirname(islandBootstrapPath)
	].filter((dir): dir is string => Boolean(dir));
	const usesGenerated =
		Boolean(reactDir) ||
		Boolean(svelteDir) ||
		Boolean(vueDir) ||
		Boolean(angularDir);
	if (usesGenerated) sourceClientRoots.push(generatedRoot);
	const clientRoot =
		sourceClientRoots.length === 1
			? (sourceClientRoots[0] ?? projectRoot)
			: commonAncestor(sourceClientRoots, projectRoot);

	const serverDirMap: { dir: string; subdir: string }[] = [];
	if (svelteDir)
		serverDirMap.push({
			dir: getFrameworkGeneratedDir('svelte', projectRoot),
			subdir: 'server'
		});
	if (vueDir)
		serverDirMap.push({
			dir: getFrameworkGeneratedDir('vue', projectRoot),
			subdir: 'server'
		});
	if (angularDir)
		serverDirMap.push({
			dir: getFrameworkGeneratedDir('angular', projectRoot),
			subdir: ''
		});

	let serverOutDir: string | undefined;
	let serverRoot: string | undefined;

	if (serverDirMap.length === 1) {
		const [firstEntry] = serverDirMap;
		if (!firstEntry)
			throw new Error('Expected at least one server directory entry');
		serverRoot = join(firstEntry.dir, firstEntry.subdir);
		serverOutDir = join(buildPath, basename(firstEntry.dir));
	} else if (serverDirMap.length > 1) {
		// Use framework dirs (not generated subdirs) as input to commonAncestor
		// so the root directory actually exists on disk.
		serverRoot = commonAncestor(
			serverDirMap.map((entry) => entry.dir),
			projectRoot
		);
		serverOutDir = buildPath;
	}

	const publicPath =
		publicDirectory && validateSafePath(publicDirectory, projectRoot);
	await tracePhase('build-dir/create', () =>
		mkdirSync(buildPath, { recursive: true })
	);
	// Before any page is written: HTML pages sign their deferred islands'
	// tokens with it (core/deferredIslandKey.ts).
	ensureDeferredIslandKey(buildPath);

	// Like the assets folder: a public folder that isn't there has nothing
	// to copy, not a reason to fail.
	if (publicPath && existsSync(publicPath)) {
		await tracePhase('public/copy', () =>
			cpSync(publicPath, buildPath, { force: true, recursive: true })
		);
		// The build's runtime files live at the build root and are never
		// served, so a public file with the same name is overwritten and 404s.
		for (const name of RUNTIME_FILE_NAMES) {
			if (isIncremental || !existsSync(join(publicPath, name))) continue;
			logWarn(
				`${join(publicDirectory ?? '', name)} is not served: "${name}" at the build root is reserved for the build's runtime files. Rename it (a web-app manifest can be "manifest.webmanifest").`
			);
		}
	}

	const pwaArtifacts = pwa
		? await tracePhase('pwa/materialize', () =>
				materializeAbsolutePwa({
					buildPath,
					config: pwa,
					generatedRoot,
					projectRoot,
					write: !isIncremental
				})
			)
		: undefined;

	const vitalsArtifacts =
		vitals && isVitalsEnabled(vitals, isDev)
			? await tracePhase('vitals/materialize', () =>
					materializeVitalsReporter({
						buildPath,
						config: vitals,
						generatedRoot,
						isDev,
						write: !isIncremental
					})
				)
			: undefined;
	// `navigation: true` on an app with static pages: the layer bundled on
	// its own for their script tag (build/navigationAutoEnable.ts).
	// Incremental builds reuse the full build's copy, as vitals does.
	if (navigationAutoEnabled() && (htmlDir || htmxDir) && !isIncremental) {
		await tracePhase('navigation/materialize', () =>
			materializeNavigationScript({ buildPath, generatedRoot, isDev })
		);
	}
	// Prepended to every framework client bundle: the PWA bootstrap and the
	// web vitals reporter, each loaded with a dynamic import.
	const clientBanner =
		[pwaArtifacts?.bootstrapBanner, vitalsArtifacts?.banner]
			.filter((banner): banner is string => Boolean(banner))
			.join('\n') || undefined;

	// Helper to find matching entry points for incremental files
	// The dependency graph already includes all dependent files in incrementalFiles
	const filterToIncrementalEntries = (
		entryPoints: string[],
		mapToSource: (entry: string) => string | null
	) => {
		if (!isIncremental || !incrementalFiles) return entryPoints;

		const normalizedIncremental = new Set(
			incrementalFiles.map((f) => resolve(f))
		);
		const matchingEntries: string[] = [];

		for (const entry of entryPoints) {
			const sourceFile = mapToSource(entry);
			if (!sourceFile) continue;
			if (!normalizedIncremental.has(resolve(sourceFile))) continue;
			matchingEntries.push(entry);
		}

		return matchingEntries;
	};

	// For incremental React builds, only generate indexes for changed files
	// NOTE: We always regenerate index files to ensure they have the latest hydration error handling logic
	if (reactIndexesPath && reactPagesPath) {
		// Always regenerate React index files to ensure latest error handling is included
		// This is safe because index files are small and generation is fast
		await tracePhase('react/index-generation', () =>
			generateReactIndexFiles(
				reactPagesPath,
				reactIndexesPath,
				hmr,
				fileRoutesOf('react')
			)
		);
	}

	// Copy assets on full builds or if assets changed. A configured folder
	// that isn't there is an empty one: Git keeps no empty folders, so a
	// fresh clone of an app whose asset folders hold nothing has none, and
	// cpSync's ENOENT failed the whole build.
	if (
		assetsPath &&
		existsSync(assetsPath) &&
		(!isIncremental ||
			normalizedIncrementalFiles?.some((f) => f.includes('/assets/')))
	) {
		await tracePhase('assets/copy', () =>
			cpSync(assetsPath, join(buildPath, 'assets'), {
				force: true,
				recursive: true
			})
		);
	}

	/* Blur placeholders for every build-time image, written beside the
	 * build for the server to load. `types/image.ts` has always promised
	 * these were "auto-generated"; until now nothing generated them and
	 * `placeholder="blur"` silently did nothing. Measured at 3.2ms and 255
	 * bytes per image. */
	if (!isIncremental) {
		const { generateBlurPlaceholders } =
			await import('../build/blurPlaceholders');
		const blurRoots = [
			join(buildPath, 'assets'),
			...(publicDirectory ? [join(buildPath)] : [])
		];
		await tracePhase('images/blur-placeholders', async () => {
			const placeholders = await generateBlurPlaceholders(
				buildPath,
				blurRoots
			);
			await Bun.write(
				join(buildPath, 'blur-placeholders.json'),
				JSON.stringify(placeholders)
			);

			return Object.keys(placeholders).length;
		});
	}

	// Self-host the configured fonts. Downloads are cached between builds,
	// so only a full build does this; incremental builds keep the manifest
	// keys from the base manifest.
	const fontResult =
		fonts && !isIncremental
			? await tracePhase('fonts/build', () =>
					buildFonts({
						buildPath,
						config: fonts,
						projectRoot,
						warn: (message) => console.warn(message)
					})
				)
			: undefined;

	// Tailwind + entry point scanning run in parallel (they're independent).
	// Tailwind also has to rerun whenever any file it scans for utility-class
	// candidates changes — that includes JS/TS/JSX/TSX/Vue/Svelte/HTML and the
	// other source extensions referenced via `@source`, not only stylesheets.
	// Without this, classes added to markup never show up in the emitted CSS.
	const tailwindSourceConfig: BuildConfig = {
		angularDirectory,
		emberDirectory,
		htmlDirectory,
		htmxDirectory,
		reactDirectory,
		svelteDirectory,
		vueDirectory
	};
	const tailwindPromise =
		tailwind &&
		(!isIncremental ||
			normalizedIncrementalFiles?.some(isTailwindCandidate))
			? tracePhase('tailwind/build', () =>
					compileTailwindConfig(
						tailwind,
						buildPath,
						styleTransformConfig,
						computeFrameworkTailwindSources(tailwindSourceConfig),
						normalizedIncrementalFiles ?? []
					)
				)
			: undefined;

	const emptyConventionResult: {
		conventions: undefined;
		pageFiles: string[];
	} = {
		conventions: undefined,
		pageFiles: []
	};
	// Universal HTML conventions can live in any framework's pages dir —
	// `error.html` / `not-found.html` are framework-agnostic and aggregate
	// into a single conventionsMap.html bucket.
	const htmlConventionDirs = [
		reactPagesPath,
		sveltePagesPath,
		vuePagesPath,
		angularPagesPath,
		emberPagesPath,
		htmlPagesPath,
		htmxPagesPath
	].filter((path): path is string => Boolean(path));
	const [
		tailwindResult,
		allReactEntries,
		allHtmlEntries,
		reactConventionResult,
		svelteConventionResult,
		vueConventionResult,
		angularConventionResult,
		emberConventionResult,
		htmlConventionResults,
		allGlobalCssEntries
	] = await Promise.all([
		tailwindPromise,
		reactIndexesPath
			? tracePhase('scan/react-indexes', () =>
					scanEntryPoints(reactIndexesPath, '*.tsx')
				)
			: [],
		tracePhase('scan/html-htmx-scripts', async () => {
			const entries = await Promise.all(
				[htmlScriptsPath, htmxScriptsPath]
					.filter((path): path is string => Boolean(path))
					.map((path) => scanEntryPoints(path, '*.{js,ts}'))
			);

			return entries.flat();
		}),
		reactPagesPath
			? tracePhase('scan/react-conventions', () =>
					scanConventions(reactPagesPath, '*.{tsx,mdx}')
				)
			: emptyConventionResult,
		sveltePagesPath
			? tracePhase('scan/svelte-conventions', () =>
					scanConventions(sveltePagesPath, PAGE_PATTERNS.svelte)
				)
			: emptyConventionResult,
		vuePagesPath
			? tracePhase('scan/vue-conventions', () =>
					scanConventions(vuePagesPath, PAGE_PATTERNS.vue)
				)
			: emptyConventionResult,
		angularPagesPath
			? tracePhase('scan/angular-conventions', () =>
					scanConventions(angularPagesPath, PAGE_PATTERNS.angular)
				)
			: emptyConventionResult,
		emberPagesPath
			? tracePhase('scan/ember-conventions', () =>
					scanConventions(emberPagesPath, PAGE_PATTERNS.ember)
				)
			: emptyConventionResult,
		tracePhase('scan/html-conventions', async () =>
			Promise.all(
				htmlConventionDirs.map((dir) =>
					scanConventions(dir, PAGE_PATTERNS.html)
				)
			)
		),
		stylesDir
			? tracePhase('scan/css', () =>
					scanCssEntryPoints(stylesDir, stylesIgnore)
				)
			: []
	]);

	// Convention files (colocated with pages) for error/loading/not-found
	const allSvelteEntries = [
		...svelteConventionResult.pageFiles,
		...fileRoutesOf('svelte').map((route) => route.source)
	];
	const allVueEntries = [
		...vueConventionResult.pageFiles,
		...fileRoutesOf('vue').map((route) => route.source)
	];
	const allAngularEntries = [
		...angularConventionResult.pageFiles,
		...fileRoutesOf('angular').map((route) => route.source)
	];
	const allEmberEntries = emberConventionResult.pageFiles;

	const conventionsMap: ConventionsMap = {};
	if (reactConventionResult.conventions)
		conventionsMap.react = reactConventionResult.conventions;
	if (svelteConventionResult.conventions)
		conventionsMap.svelte = svelteConventionResult.conventions;
	if (vueConventionResult.conventions)
		conventionsMap.vue = vueConventionResult.conventions;
	if (angularConventionResult.conventions)
		conventionsMap.angular = angularConventionResult.conventions;
	if (emberConventionResult.conventions)
		conventionsMap.ember = emberConventionResult.conventions;
	// Route folders' own `error` and `not-found` files, compiled with
	// the conventions above.
	await Promise.all(
		(['react', 'svelte', 'vue', 'angular'] as const).map((framework) =>
			addRouteFolderConventions(conventionsMap, framework)
		)
	);
	// Merge html convention scans from every framework pages dir. error.html
	// / not-found.html in any pages dir become the universal HTML fallback;
	// later directories lose to earlier ones on collision (warn).
	const htmlDefaults: FrameworkConventions = {};
	const htmlPages: Record<string, PageConventions> = {};
	const htmlConventionSources: string[] = [];
	for (let idx = 0; idx < htmlConventionResults.length; idx++) {
		const result = htmlConventionResults[idx];
		if (!result?.conventions) continue;

		const dirLabel = htmlConventionDirs[idx] ?? '<unknown>';
		const { defaults: scannedDefaults, pages: scannedPages } =
			result.conventions;
		// The HTMX directory's own conventions are also kept under
		// `conventionsMap.htmx` for HTMX pages, so a duplicate from there
		// isn't ignored and needs no warning.
		const isHtmxDir = dirLabel === htmxPagesPath;
		if (scannedDefaults?.error && !htmlDefaults.error) {
			htmlDefaults.error = scannedDefaults.error;
			htmlConventionSources.push(scannedDefaults.error);
		} else if (scannedDefaults?.error && !isHtmxDir) {
			logWarn(
				`Multiple error.html files found; using ${htmlDefaults.error} and ignoring ${scannedDefaults.error} (${dirLabel}).`
			);
		}
		if (scannedDefaults?.notFound && !htmlDefaults.notFound) {
			htmlDefaults.notFound = scannedDefaults.notFound;
			htmlConventionSources.push(scannedDefaults.notFound);
		} else if (scannedDefaults?.notFound && !isHtmxDir) {
			logWarn(
				`Multiple not-found.html files found; using ${htmlDefaults.notFound} and ignoring ${scannedDefaults.notFound} (${dirLabel}).`
			);
		}
		if (scannedDefaults?.loading && !htmlDefaults.loading) {
			htmlDefaults.loading = scannedDefaults.loading;
			htmlConventionSources.push(scannedDefaults.loading);
		}
		if (scannedPages) {
			for (const [pageName, page] of Object.entries(scannedPages)) {
				if (!htmlPages[pageName]) htmlPages[pageName] = {};
				if (page.error && !htmlPages[pageName].error) {
					htmlPages[pageName].error = page.error;
					htmlConventionSources.push(page.error);
				}
				if (page.loading && !htmlPages[pageName].loading) {
					htmlPages[pageName].loading = page.loading;
					htmlConventionSources.push(page.loading);
				}
			}
		}
	}
	if (
		htmlDefaults.error ||
		htmlDefaults.notFound ||
		htmlDefaults.loading ||
		Object.keys(htmlPages).length > 0
	) {
		// Materialize html convention files into a stable build/conventions/html/
		// location so production runtime can read them after the source tree is
		// stripped. cpSync keeps the file as-is (no compile step needed for html).
		const htmlConventionsOutDir = join(buildPath, 'conventions', 'html');
		mkdirSync(htmlConventionsOutDir, { recursive: true });
		const htmlPathRemap = new Map<string, string>();
		for (const sourcePath of htmlConventionSources) {
			const dest = join(htmlConventionsOutDir, basename(sourcePath));
			cpSync(sourcePath, dest, { force: true });
			htmlPathRemap.set(sourcePath, dest);
		}
		const remap = (path: string | undefined) =>
			path ? (htmlPathRemap.get(path) ?? path) : undefined;

		const htmlConventions: FrameworkConventionEntry = {};
		const remappedDefaults: FrameworkConventions = {};
		const errorRemap = remap(htmlDefaults.error);
		if (errorRemap) remappedDefaults.error = errorRemap;
		const notFoundRemap = remap(htmlDefaults.notFound);
		if (notFoundRemap) remappedDefaults.notFound = notFoundRemap;
		const loadingRemap = remap(htmlDefaults.loading);
		if (loadingRemap) remappedDefaults.loading = loadingRemap;
		if (
			remappedDefaults.error ||
			remappedDefaults.notFound ||
			remappedDefaults.loading
		) {
			htmlConventions.defaults = remappedDefaults;
		}
		if (Object.keys(htmlPages).length > 0) {
			const remappedPages: Record<string, PageConventions> = {};
			for (const [pageName, page] of Object.entries(htmlPages)) {
				const entry: PageConventions = {};
				const errorPath = remap(page.error);
				if (errorPath) entry.error = errorPath;
				const loadingPath = remap(page.loading);
				if (loadingPath) entry.loading = loadingPath;
				remappedPages[pageName] = entry;
			}
			htmlConventions.pages = remappedPages;
		}
		conventionsMap.html = htmlConventions;
	}

	// HTMX pages first use the conventions in the HTMX pages directory, then
	// fall back to the shared html bucket above (which also includes them).
	const htmxConventionResult = htmxPagesPath
		? htmlConventionResults[htmlConventionDirs.indexOf(htmxPagesPath)]
		: undefined;
	if (htmxConventionResult?.conventions) {
		conventionsMap.htmx = materializeStaticConventions(
			htmxConventionResult.conventions,
			join(buildPath, 'conventions', 'htmx')
		);
	}

	await addStaticRouteFolderConventions(
		conventionsMap,
		'html',
		join(buildPath, 'conventions', 'html')
	);
	await addStaticRouteFolderConventions(
		conventionsMap,
		'htmx',
		join(buildPath, 'conventions', 'htmx')
	);
	reportFolderNotFoundConflicts(conventionsMap, isDev);

	// Warn if multiple frameworks define not-found convention files
	const notFoundFrameworks = (
		['react', 'svelte', 'vue', 'angular', 'ember', 'html'] as const
	).filter((framework) => conventionsMap[framework]?.defaults?.notFound);
	if (notFoundFrameworks.length > 1) {
		logWarn(
			`Multiple frameworks define not-found convention files: ${notFoundFrameworks.join(', ')}. ` +
				`Only one will be used (priority: ${notFoundFrameworks[0]}). ` +
				`Remove not-found files from other frameworks to avoid ambiguity.`
		);
	}
	// When HTML/HTMX pages change, we must include their CSS and scripts in the build
	// so the manifest has those entries for updateAssetPaths. Otherwise incremental
	// builds drop them and updateAssetPaths fails with "no manifest entry".
	const shouldIncludeHtmlAssets =
		!isIncremental ||
		normalizedIncrementalFiles?.some(
			(f) =>
				f.includes('/html/') && (f.endsWith('.html') || isStylePath(f))
		);
	// Dev on-demand pages (`options.deferPageEntries`, dev/HMR builds only):
	// page entries are skipped unless their source is in `except` — the
	// live set of pages the dev server has been asked for. The initial
	// build passes an empty set, so it only produces conventions, vendor,
	// CSS, workers, islands and static pages; each page is then built by
	// an incremental `build({ incrementalFiles: [pageSource] })` from the
	// first request. Applies on top of the incremental filter so a
	// dependency-expanded rebuild never drags in pages nobody opened.
	const deferPageEntries = hmr ? options?.deferPageEntries : undefined;
	const identityEntry = (entry: string) => entry;
	const selectPageEntries = (
		entryPoints: string[],
		mapToSource: (entry: string) => string | null
	) => {
		const scoped = isIncremental
			? filterToIncrementalEntries(entryPoints, mapToSource)
			: entryPoints;
		if (!deferPageEntries) return scoped;

		return scoped.filter((entry) => {
			const source = mapToSource(entry);

			return (
				source !== null && deferPageEntries.except.has(resolve(source))
			);
		});
	};
	// Map index entry (indexes/ReactExample.tsx) to source page (pages/ReactExample.tsx)
	const mapReactIndexToPage = (entry: string) => {
		if (
			reactIndexesPath &&
			reactPagesPath &&
			entry.startsWith(resolve(reactIndexesPath))
		) {
			const pageName = basename(entry, '.tsx');

			return (
				fileRouteNamed(pageName)?.source ??
				join(reactPagesPath, `${pageName}.tsx`)
			);
		}

		return null;
	};
	// Filter entries for incremental builds
	// For React: map index entries back to their source pages
	const reactEntries =
		reactIndexesPath && reactPagesPath
			? selectPageEntries(allReactEntries, mapReactIndexToPage)
			: allReactEntries;

	const htmlEntries =
		isIncremental &&
		(htmlScriptsPath || htmxScriptsPath) &&
		!shouldIncludeHtmlAssets
			? filterToIncrementalEntries(allHtmlEntries, identityEntry)
			: allHtmlEntries;

	// For Svelte/Vue/Angular: entries are the page files themselves
	const svelteEntries = selectPageEntries(allSvelteEntries, identityEntry);

	const vueEntries = selectPageEntries(allVueEntries, identityEntry);

	const angularEntries = selectPageEntries(allAngularEntries, identityEntry);

	const emberEntries = selectPageEntries(allEmberEntries, identityEntry);

	// Every page the scan found, so the dev server can map a manifest key
	// (`PortalIndex`, `Portal`, `PortalCSS`) back to its source file for
	// the on-demand build. Dev only — production never reads it.
	const pageEntries: DevPageEntry[] = hmr
		? [
				...allReactEntries
					.map(mapReactIndexToPage)
					.filter((source): source is string => source !== null)
					.map((source) => toDevPageEntry('react', source)),
				...allSvelteEntries.map((source) =>
					toDevPageEntry('svelte', source)
				),
				...allVueEntries.map((source) => toDevPageEntry('vue', source)),
				...allAngularEntries.map((source) =>
					toDevPageEntry('angular', source)
				),
				...allEmberEntries.map((source) =>
					toDevPageEntry('ember', source)
				)
			]
		: [];

	// CSS @import/preprocessor dependencies are not JS graph edges. A changed
	// partial can live outside stylesConfig, so rebuild the configured style
	// entries on any style edit rather than serving their previous bytes.
	const globalCssEntries =
		!isIncremental || incrementalFiles?.some(isStylePath)
			? allGlobalCssEntries
			: filterToIncrementalEntries(allGlobalCssEntries, (entry) => entry);

	// Start HMR client build early — it has no dependency on compile/bunBuild
	// results and will resolve during the compile phase for free.
	const hmrClientBundlePromise =
		hmr && (htmlDir || htmxDir) ? buildHMRClient() : undefined;
	const allFrameworkDirs = [
		reactDir,
		svelteDir,
		vueDir,
		angularDir,
		htmlDir,
		htmxDir
	].filter((dir): dir is string => Boolean(dir));
	const urlReferencedFilesPromise = tracePhase('scan/worker-references', () =>
		scanWorkerReferences(allFrameworkDirs, hmr)
	);

	// Angular HMR Optimization — Skip Svelte/Vue compilation when their entries are
	// empty during incremental builds (avoids importing/initializing unused compilers)
	const shouldCompileSvelte = svelteDir && svelteEntries.length > 0;
	const shouldCompileVue = vueDir && vueEntries.length > 0;
	const shouldCompileAngular = angularDir && angularEntries.length > 0;

	// Pages registered with `client: 'none'`, found by statically scanning
	// project source for the page handler calls that say so (see
	// `scanServerOnlyPages` for the detection contract). They render on
	// the server only, so their client hydration index and page client
	// bundle are not built. A name the scan cannot resolve keeps its
	// bundle (today's behavior); it never produces a false positive.
	const serverOnlyPages =
		reactDir ||
		shouldCompileSvelte ||
		shouldCompileVue ||
		shouldCompileAngular
			? await tracePhase('scan/server-only-pages', async () => {
					const { scanServerOnlyPages } =
						await import('../build/scanServerOnlyPages');

					const scanned = scanServerOnlyPages(projectRoot, hmr);
					/* File routes say it in their server module
					 * (`export const client = 'none'`), read by the route
					 * scan above. */
					for (const framework of [
						'angular',
						'react',
						'svelte',
						'vue'
					] as const)
						fileRoutesOf(framework)
							.filter((route) => route.serverOnly)
							.forEach((route) =>
								scanned[framework].add(route.name)
							);

					return scanned;
				})
			: undefined;
	/* Whether a page's client entry (index, or page client module) is
	 * one of those, by the manifest name its file gives it. */
	const isServerOnlyClientEntry = (
		framework: 'angular' | 'react' | 'svelte',
		path: string
	) => {
		const pages = serverOnlyPages?.[framework];
		if (!pages || pages.size === 0) return false;
		const name = toPascal(basename(path, extname(path)));

		return [...pages].some((page) => toPascal(page) === name);
	};
	const ssrOnlyVueEntries = new Set(
		shouldCompileVue && serverOnlyPages
			? vueEntries
					.filter((entry) =>
						serverOnlyPages.vue.has(
							fileRouteFor(entry)?.name ?? basename(entry, '.vue')
						)
					)
					.map((entry) => resolve(entry))
			: []
	);
	const shouldCompileEmber = emberDir && emberEntries.length > 0;

	// Deferred pages: the boot build compiles no Angular page, but the
	// Angular fast path still needs a fingerprint baseline per component
	// or the first structural edit (mount path, providers, imports) is
	// misclassified as a Tier 0 template swap.
	if (hmr && angularDir && deferPageEntries && !shouldCompileAngular) {
		await tracePhase('angular/prime-hmr-fingerprints', () =>
			primeAngularHmrFingerprints(angularDir)
		);
	}

	const emptyStringArray: string[] = [];
	const islandBuildInfo = islandRegistryPath
		? await tracePhase('islands/registry', () =>
				loadIslandRegistryBuildInfo(islandRegistryPath)
			)
		: null;
	// Rewrites the island registry's eager cross-framework component imports to
	// lazy `{ source, export }` definitions in every bundle, so a host of one
	// framework doesn't try to bundle another framework's raw island source
	// (which it can't resolve/compile). See islandRegistryTransform.ts.
	const islandRegistryPlugin = islandBuildInfo
		? createIslandRegistryDefinitionPlugin({
				definitions: islandBuildInfo.definitions,
				resolvedRegistryPath: islandBuildInfo.resolvedRegistryPath
			})
		: undefined;
	const islandRegistryPlugins = islandRegistryPlugin
		? [islandRegistryPlugin]
		: [];
	const islandFrameworkSources = islandBuildInfo
		? collectIslandFrameworkSources(islandBuildInfo)
		: {};
	const islandSvelteSources =
		islandFrameworkSources.svelte ?? emptyStringArray;
	const islandVueSources = islandFrameworkSources.vue ?? emptyStringArray;
	const islandAngularSources =
		islandFrameworkSources.angular ?? emptyStringArray;
	const shouldCompileIslandSvelte =
		svelteDir && islandSvelteSources.length > 0;
	const shouldCompileIslandVue = vueDir && islandVueSources.length > 0;
	const shouldCompileIslandAngular =
		angularDir && islandAngularSources.length > 0;
	/* Each of those gates needs the framework's PAGES directory, while
	 * island sources come from the registry and need no such directory.
	 * An island of a framework with no directory configured therefore
	 * never compiles, and `islandEntries` falls back to emitting the
	 * registry definition — whose component is null. The build succeeded
	 * and the island was dead. Fail instead, naming the key to set; see
	 * build/islandFrameworkDirectories.ts for why making it compile is a
	 * follow-up rather than a line here. */
	const islandDirectoryProblems = findIslandFrameworkDirectoryProblems({
		configured: {
			angular: Boolean(angularDir),
			react: Boolean(reactDir),
			svelte: Boolean(svelteDir),
			vue: Boolean(vueDir)
		},
		sources: islandFrameworkSources
	});
	if (islandDirectoryProblems.length > 0)
		throw new Error(
			islandFrameworkDirectoryMessage(islandDirectoryProblems)
		);

	// Scan backend code for `handleAngularPageRequest({...})` calls and
	// emit per-page providers files + a shared route-mounts map under
	// `.absolutejs/generated/angular/`. Has to run BEFORE the parallel
	// compileAngular invocations below — both the page and island
	// compiles read the generated files. Cheap (AST pass over backend
	// `.ts` files, only fires when Angular is in use) and idempotent.
	let angularProvidersInjection:
		| import('../build/compileAngular').AngularProvidersInjection
		| undefined = undefined;
	let angularAppProvidersSource: string | undefined = undefined;
	if (shouldCompileAngular && angularDir) {
		await tracePhase('scan/angular-handlers', async () => {
			const { runAngularHandlerScan } =
				await import('../build/runAngularHandlerScan');
			const { parseAngularProvidersImport } =
				await import('../build/parseAngularConfigImports');
			const scanResult = runAngularHandlerScan(projectRoot, angularDir);
			const providersImport = parseAngularProvidersImport(projectRoot);
			// Build the per-page injection map whether or not a global
			// `angular.providers` binding exists. Router pages (those that
			// `export const routes`) get `provideRouter` + `APP_BASE_HREF`
			// injected from the scan alone; the global `appProviders` spread
			// is added on top only when a binding is configured.
			angularAppProvidersSource = providersImport?.absolutePath;
			const pagesByFile = new Map<
				string,
				{ hasRoutes: boolean; basePath: string | null }
			>();
			const basePathByKey = new Map<string, string | null>();
			for (const call of scanResult.calls) {
				basePathByKey.set(
					call.manifestKey,
					call.mountPath?.endsWith('/*')
						? call.mountPath.slice(0, -1)
						: null
				);
			}
			// `pageRoutes` covers every `.ts` under `angularDirectory`, so
			// this also fills entries for pages without a `routes` export
			// (they default to `hasRoutes: false`).
			for (const route of scanResult.pageRoutes) {
				const basePath = basePathByKey.get(route.manifestKey) ?? null;
				const normalizedBase = basePath === '/' ? null : basePath;
				pagesByFile.set(route.pageFile, {
					basePath: normalizedBase,
					hasRoutes: route.hasRoutes
				});
			}
			angularProvidersInjection = {
				appProvidersSource: providersImport?.absolutePath ?? null,
				pagesByFile,
				...(angular?.router === undefined
					? {}
					: { router: angular.router })
			};
		});
	}

	const [
		{ svelteServerPaths, svelteIndexPaths, svelteClientPaths },
		{
			vueServerPaths,
			vueIndexPaths,
			vueClientPaths,
			vueCssPaths,
			vueSpaRoutesBySource
		},
		{ clientPaths: angularClientPaths, serverPaths: angularServerPaths },
		{ serverPaths: emberServerPaths },
		{ svelteClientPaths: islandSvelteClientPaths },
		{
			vueClientPaths: islandVueClientPaths,
			vueCssPathsBySource: islandVueCssPathsBySource
		},
		// Each island source's compiled component module, keyed by source.
		islandAngularClientPathMap
	] = await Promise.all([
		shouldCompileSvelte
			? tracePhase('compile/svelte', () =>
					import('../build/compileSvelte').then((mod) =>
						mod.compileSvelte(
							svelteEntries,
							svelteDir,
							new Map(),
							hmr,
							styleTransformConfig
						)
					)
				)
			: {
					svelteClientPaths: [...emptyStringArray],
					svelteIndexPaths: [...emptyStringArray],
					svelteServerPaths: [...emptyStringArray]
				},
		shouldCompileVue
			? tracePhase('compile/vue', () =>
					import('../build/compileVue').then((mod) =>
						mod.compileVue(
							vueEntries,
							vueDir,
							hmr,
							styleTransformConfig,
							ssrOnlyVueEntries
						)
					)
				)
			: {
					vueClientPaths: [...emptyStringArray],
					vueCssPaths: [...emptyStringArray],
					vueIndexPaths: [...emptyStringArray],
					vueServerPaths: [...emptyStringArray],
					vueSpaRoutesBySource: new Map<
						string,
						{ path: string; importPath: string }[]
					>()
				},
		shouldCompileAngular
			? tracePhase('compile/angular', async () => {
					const mod = await import('../build/compileAngular');
					// Compile the user's `angular.providers` source
					// (typically `appProviders.ts`) separately first.
					// `compileAngularFileJIT` walks its transitive `.ts`
					// imports and inlines every component's
					// `templateUrl`/`styleUrls`, writing the resulting
					// `.js` outputs into the angular generated tree.
					// `compileAngular` then references the compiled
					// `appProviders.js` directly from each page's
					// server output via an injected
					// `import { appProviders } from "<rel>"` — single
					// module graph, no `.providers.ts` indirection, no
					// circular ESM cycle when a router page exports
					// `routes`.
					if (angularAppProvidersSource && angularDir) {
						const {
							getFrameworkGeneratedDir: resolveGeneratedDirectory
						} = await import('../utils/generatedDir');
						const compiledRoot = resolveGeneratedDirectory(
							'angular',
							projectRoot
						);
						await mod.compileAngularFileJIT(
							angularAppProvidersSource,
							compiledRoot,
							angularDir,
							styleTransformConfig
						);
					}
					const result = await mod.compileAngular(
						angularEntries,
						angularDir,
						hmr,
						styleTransformConfig,
						angularProvidersInjection
					);
					// In dev mode, prime the fast-HMR fingerprint cache
					// for every component .ts file so the first user
					// edit has a baseline. Without this, the first
					// edit always reports `cachedFingerprint ===
					// undefined` and structural changes (`imports`,
					// `hostDirectives`, `providers`, etc.) silently
					// run through Tier 0 instead of escalating to
					// Tier 1b.
					if (hmr) await primeAngularHmrFingerprints(angularDir);

					return result;
				})
			: {
					clientPaths: [...emptyStringArray],
					serverPaths: [...emptyStringArray]
				},
		shouldCompileEmber
			? tracePhase('compile/ember', () =>
					import('../build/compileEmber').then((mod) =>
						mod.compileEmber(
							emberEntries,
							emberDir,
							projectRoot,
							hmr
						)
					)
				)
			: {
					clientPaths: [...emptyStringArray],
					serverPaths: [...emptyStringArray]
				},
		shouldCompileIslandSvelte
			? tracePhase('compile/island-svelte', () =>
					import('../build/compileSvelte').then((mod) =>
						// External CSS: an island's styles ship as a linked
						// stylesheet, never a runtime-injected inline
						// <style> a nonce-based CSP would block.
						mod.compileSvelte(
							islandSvelteSources,
							svelteDir,
							new Map(),
							hmr,
							styleTransformConfig,
							{ externalCss: true }
						)
					)
				)
			: {
					svelteClientPaths: [...emptyStringArray]
				},
		shouldCompileIslandVue
			? tracePhase('compile/island-vue', () =>
					import('../build/compileVue').then((mod) =>
						mod.compileVue(
							islandVueSources,
							vueDir,
							hmr,
							styleTransformConfig
						)
					)
				)
			: {
					vueClientPaths: [...emptyStringArray],
					vueCssPathsBySource: new Map<string, string[]>()
				},
		shouldCompileIslandAngular
			? tracePhase('compile/island-angular', () =>
					import('../build/compileAngular').then((mod) =>
						mod.compileAngularIslandModules(
							islandAngularSources,
							join(
								process.cwd(),
								'.absolutejs',
								'generated',
								'angular-islands'
							),
							hmr,
							styleTransformConfig
						)
					)
				)
			: new Map<string, string>()
	]);

	const islandSvelteClientPathMap = new Map<string, string>();
	for (let idx = 0; idx < islandSvelteSources.length; idx++) {
		const sourcePath = islandSvelteSources[idx];
		const clientPath = islandSvelteClientPaths[idx];
		if (!sourcePath || !clientPath) continue;
		islandSvelteClientPathMap.set(resolve(sourcePath), clientPath);
	}

	const islandVueClientPathMap = new Map<string, string>();
	for (let idx = 0; idx < islandVueSources.length; idx++) {
		const sourcePath = islandVueSources[idx];
		const clientPath = islandVueClientPaths[idx];
		if (!sourcePath || !clientPath) continue;
		islandVueClientPathMap.set(resolve(sourcePath), clientPath);
	}

	// Compile convention files (error/loading/not-found) into build/conventions/
	// so runtime SSR can import them from the build output instead of source.
	const reactConventionSources = collectConventionSourceFiles(
		conventionsMap.react
	);
	const svelteConventionSources = collectConventionSourceFiles(
		conventionsMap.svelte
	);
	const vueConventionSources = collectConventionSourceFiles(
		conventionsMap.vue
	);
	const angularConventionSources = collectConventionSourceFiles(
		conventionsMap.angular
	);
	let conventionOutputPaths: string[] = [];

	if (
		reactConventionSources.length > 0 ||
		svelteConventionSources.length > 0 ||
		vueConventionSources.length > 0 ||
		angularConventionSources.length > 0
	) {
		const compileReactConventions = async () => {
			if (reactConventionSources.length === 0) return emptyStringArray;

			const destDir = join(buildPath, 'conventions', 'react');
			rmSync(destDir, { force: true, recursive: true });
			mkdirSync(destDir, { recursive: true });
			// A convention page calls hooks on the renderer's React, never a
			// copy of its own (build/conventionReactRuntime.ts).
			const conventionReactRuntime =
				await createConventionReactRuntimePlugin();

			const destPaths = await Promise.all(
				reactConventionSources.map(async (source, idx) => {
					const result = await bunBuild({
						entrypoints: [source],
						format: 'esm',
						jsx: { development: false },
						minify: !isDev,
						naming: `${idx}-[name].[ext]`,
						outdir: destDir,
						plugins: [
							createAssetUrlPlugin(
								buildPath,
								svgComponentDirectories
							),
							conventionReactRuntime,
							...devServerExternalsPlugins,
							stylePreprocessorPlugin,
							createBunStringRawUnicodePlugin()
						],
						root: dirname(source),
						target: 'bun',
						throw: false,
						...projectTsconfig()
					});
					if (!result.success) {
						outputLogs(result.logs);
						throw new Error(
							`Failed to compile React convention: ${source}`
						);
					}

					const output = result.outputs.find((artifact) =>
						artifact.path.endsWith('.js')
					);
					if (!output)
						throw new Error(
							`React convention did not emit JavaScript: ${source}`
						);

					return output.path;
				})
			);

			return destPaths;
		};

		const [
			reactConvPaths,
			svelteConvResult,
			vueConvResult,
			angularConvResult
		] = await Promise.all([
			tracePhase('compile/convention-react', compileReactConventions),
			svelteConventionSources.length > 0 && svelteDir
				? tracePhase('compile/convention-svelte', () =>
						import('../build/compileSvelte').then((mod) =>
							mod.compileSvelte(
								svelteConventionSources,
								svelteDir,
								new Map(),
								false,
								styleTransformConfig
							)
						)
					)
				: { svelteServerPaths: emptyStringArray },
			vueConventionSources.length > 0 && vueDir
				? tracePhase('compile/convention-vue', () =>
						import('../build/compileVue').then((mod) =>
							mod.compileVue(
								vueConventionSources,
								vueDir,
								false,
								styleTransformConfig
							)
						)
					)
				: { vueServerPaths: emptyStringArray },
			angularConventionSources.length > 0 && angularDir
				? tracePhase('compile/convention-angular', () =>
						import('../build/compileAngular').then((mod) =>
							mod.compileAngular(
								angularConventionSources,
								angularDir,
								hmr,
								styleTransformConfig
							)
						)
					)
				: { serverPaths: emptyStringArray }
		]);

		// Bundle compiled convention files to build/conventions/{framework}/
		// so compiled executables can import them from the materialized runtime
		// directory without relying on the app's node_modules tree.
		const bundleConventionFiles = async (
			framework: string,
			compiledPaths: string[]
		) => {
			const destDir = join(buildPath, 'conventions', framework);
			rmSync(destDir, { force: true, recursive: true });
			mkdirSync(destDir, { recursive: true });
			const destPaths = await Promise.all(
				compiledPaths.map(async (compiledPath, idx) => {
					const name = basename(compiledPath).replace(/\.[^.]+$/, '');
					const result = await bunBuild({
						define: serverDefine,
						entrypoints: [compiledPath],
						format: 'esm',
						minify: !isDev,
						naming: `${idx}-${name}.[ext]`,
						outdir: destDir,
						plugins: [
							createAssetUrlPlugin(
								buildPath,
								svgComponentDirectories
							),
							...devServerExternalsPlugins,
							createBunStringRawUnicodePlugin()
						],
						splitting: false,
						target: 'bun',
						throw: false
					});
					if (!result.success) {
						outputLogs(result.logs);
						throw new Error(
							`Failed to bundle ${framework} convention: ${compiledPath}`
						);
					}
					const output = result.outputs.find((artifact) =>
						artifact.path.endsWith('.js')
					);
					if (!output)
						throw new Error(
							`${framework} convention did not emit JavaScript: ${compiledPath}`
						);

					return output.path;
				})
			);

			return destPaths;
		};

		const [svelteDests, vueDests, angularDests] = await Promise.all([
			tracePhase('bundle/convention-svelte', () =>
				bundleConventionFiles(
					'svelte',
					svelteConvResult.svelteServerPaths
				)
			),
			tracePhase('bundle/convention-vue', () =>
				bundleConventionFiles('vue', vueConvResult.vueServerPaths)
			),
			tracePhase('bundle/convention-angular', () =>
				bundleConventionFiles('angular', angularConvResult.serverPaths)
			)
		]);
		conventionOutputPaths = [
			...reactConvPaths,
			...svelteDests,
			...vueDests,
			...angularDests
		];

		updateConventionCompiledPaths(
			conventionsMap.react,
			reactConventionSources,
			reactConvPaths
		);
		updateConventionCompiledPaths(
			conventionsMap.svelte,
			svelteConventionSources,
			svelteDests
		);
		updateConventionCompiledPaths(
			conventionsMap.vue,
			vueConventionSources,
			vueDests
		);
		updateConventionCompiledPaths(
			conventionsMap.angular,
			angularConventionSources,
			angularDests
		);
	}

	const serverEntryPoints = [
		...svelteServerPaths,
		...vueServerPaths,
		...angularServerPaths
	];
	const reactClientEntryPoints = reactEntries.filter(
		(entry) => !isServerOnlyClientEntry('react', entry)
	);
	// Client modules (build/clientModules.ts): built with the React pages,
	// through stubs in the generated React directory so they share its root.
	const clientModuleStubDir = join(
		getFrameworkGeneratedDir('react'),
		'modules'
	);
	if (reactDir && clientModules && !isIncremental)
		reactClientEntryPoints.push(
			...writeClientModuleStubs(
				resolveClientModules(clientModules, projectRoot),
				clientModuleStubDir
			)
		);
	// Scan for files referenced by new URL('./path', import.meta.url) — these
	// are regular files (e.g. workers) that Bun.build won't follow automatically.
	const urlReferencedFiles = await urlReferencedFilesPromise;

	// In dev (hmr=true), serve Angular page modules via moduleServer
	// instead of bundling them. The hydration TS files written by
	// `compileAngular` are served at `/@src/<rel>` URLs and the
	// browser fetches each Angular module on demand — matching how
	// React/Svelte work in dev. Bundling in production / non-HMR
	// builds is unchanged.
	const hydratedAngularClientPaths = angularClientPaths.filter(
		(path) => !isServerOnlyClientEntry('angular', path)
	);
	const skipAngularClientBundle =
		hmr && hydratedAngularClientPaths.length > 0;
	const nonReactClientEntryPoints = [
		...svelteIndexPaths.filter(
			(path) => !isServerOnlyClientEntry('svelte', path)
		),
		...svelteClientPaths.filter(
			(path) => !isServerOnlyClientEntry('svelte', path)
		),
		...htmlEntries,
		...vueIndexPaths,
		...vueClientPaths,
		...(skipAngularClientBundle ? [] : hydratedAngularClientPaths),
		...(islandBootstrapPath ? [islandBootstrapPath] : [])
	];
	const [onlyWorkerClientEntry] = urlReferencedFiles;
	const workerClientRoot =
		urlReferencedFiles.length === 1 && onlyWorkerClientEntry
			? dirname(onlyWorkerClientEntry)
			: commonAncestor(
					urlReferencedFiles.map((file) => dirname(file)),
					projectRoot
				);
	const islandEntryResult = islandBuildInfo
		? await tracePhase('islands/client-entry-generation', () =>
				generateIslandEntryPoints({
					buildInfo: islandBuildInfo,
					buildPath,
					clientPathMaps: {
						angular: islandAngularClientPathMap,
						svelte: islandSvelteClientPathMap,
						vue: islandVueClientPathMap
					},
					cssPathMaps: {
						vue: islandVueCssPathsBySource
					}
				})
			)
		: {
				entries: [],
				generatedRoot: join(buildPath, '_island_entries')
			};
	// `islands: { registry }` alone is enough for islands to hydrate: with no
	// `islands.bootstrap`, build a default one (startIslands + a manifest
	// resolver) next to the island chunks. See build/islandBootstrap.ts.
	const defaultIslandBootstrapPath =
		islandBuildInfo &&
		!islandBootstrapPath &&
		islandEntryResult.entries.length > 0
			? writeDefaultIslandBootstrap(islandEntryResult.generatedRoot)
			: undefined;
	// `live: true`: the script that refreshes open pages when the server
	// publishes a topic they show (client/livePages.ts), built beside the
	// island chunks so it shares their runtime chunks.
	const livePagesEntryPath = live
		? writeLivePagesEntry(islandEntryResult.generatedRoot)
		: undefined;
	const islandClientEntryPoints = [
		...islandEntryResult.entries.map((entry) => entry.entryPath),
		...(defaultIslandBootstrapPath ? [defaultIslandBootstrapPath] : []),
		...(livePagesEntryPath ? [livePagesEntryPath] : [])
	];

	// A deferred-page dev build legitimately has no page entries yet; it
	// still has to run through to the manifest (conventions, CSS, static
	// pages) so the dev server boots with a real, if small, manifest.
	if (
		!deferPageEntries &&
		emberServerPaths.length === 0 &&
		serverEntryPoints.length === 0 &&
		reactClientEntryPoints.length === 0 &&
		nonReactClientEntryPoints.length === 0 &&
		urlReferencedFiles.length === 0 &&
		islandClientEntryPoints.length === 0 &&
		globalCssEntries.length === 0 &&
		htmxDir === undefined &&
		htmlDir === undefined
	) {
		logWarn('No entry points found, manifest will be empty');
		sendTelemetryEvent('build:empty', {
			configuredDirs: {
				angular: Boolean(angularDir),
				html: Boolean(htmlDir),
				htmx: Boolean(htmxDir),
				react: Boolean(reactDir),
				svelte: Boolean(svelteDir),
				vue: Boolean(vueDir)
			},
			filteredEntries: {
				angular: angularEntries.length,
				html: htmlEntries.length,
				react: reactEntries.length,
				svelte: svelteEntries.length,
				vue: vueEntries.length
			},
			frameworks: frameworkNames,
			incremental: Boolean(isIncremental),
			mode: mode ?? (isDev ? 'development' : 'production'),
			scannedEntries: {
				angular: allAngularEntries.length,
				html: allHtmlEntries.length,
				react: allReactEntries.length,
				svelte: allSvelteEntries.length,
				vue: allVueEntries.length
			}
		});
		/* Empty, but written. The production server reads this file to
		 * start, so a build that wrote none left an app with no pages —
		 * an API, or one whose every page is a `Response` it builds
		 * itself — unable to start at all. An empty manifest is also the
		 * truth, and it replaces one a previous build with pages left. */
		if (!isIncremental) {
			mkdirSync(buildPath, { recursive: true });
			writeFileSync(join(buildPath, 'manifest.json'), '{}');
		}
		writeBuildTrace(buildPath);

		return { fileGraph };
	}

	// In dev, add the _refresh entry to force React into a shared chunk
	// so HMR can re-import component entries without duplicating React.
	// Only add when React entries exist (i.e. React files actually changed
	// or this is a full build) to avoid producing stale React outputs
	// during non-React incremental rebuilds.
	if (hmr && reactIndexesPath && reactClientEntryPoints.length > 0) {
		const refreshEntry = join(reactIndexesPath, '_refresh.tsx');
		if (!reactClientEntryPoints.includes(refreshEntry))
			reactClientEntryPoints.push(refreshEntry);
	}

	// In dev mode, externalize React so imports get rewritten to stable
	// vendor file paths. If module-level state was lost (Bun --hot
	// re-evaluated devVendorPaths.ts), recompute and restore it.
	// React islands need the shared vendor even without React pages: the
	// islands bootstrap and each island chunk are separate entries, and
	// without one React instance between them hydration dies on a null hook
	// dispatcher (`Cannot read properties of null (reading 'useState')`).
	const usesReactClient =
		Boolean(reactDir) ||
		Boolean(
			islandBuildInfo?.definitions.some(
				(definition) => definition.framework === 'react'
			)
		);
	let vendorPaths = getDevVendorPaths();
	if (!vendorPaths && hmr && usesReactClient) {
		const { computeVendorPaths } =
			await import('../build/buildReactVendor');
		vendorPaths = computeVendorPaths();
		setDevVendorPaths(vendorPaths);
	}
	// Production: dev pre-builds the React vendor in devBuild.ts; prod has no
	// equivalent, so build it here and populate the path map. Without this,
	// React is never externalized and gets inlined into the host page AND every
	// React island bundle — two+ React copies → "Invalid hook call" / null
	// dispatcher when islands hydrate. Mirrors the Angular prod block below.
	if (!hmr && usesReactClient) {
		const { buildReactVendor, computeVendorPaths } =
			await import('../build/buildReactVendor');
		await tracePhase('vendor/react', () =>
			buildReactVendor(buildPath, { production: !isDev })
		);
		vendorPaths = computeVendorPaths();
		setDevVendorPaths(vendorPaths);
	}
	let angularVendorPaths = getAngularVendorPaths();
	if (!angularVendorPaths && hmr && angularDir) {
		const { computeAngularVendorPaths } =
			await import('../build/buildAngularVendor');
		angularVendorPaths = computeAngularVendorPaths(
			globalThis.__angularVendorSpecifiers
		);
		setAngularVendorPaths(angularVendorPaths);
	}
	// §1.1 — in HMR mode, intentionally leave `angularServerVendorPaths`
	// empty. `devBuild.ts` no longer builds the Angular server vendor
	// (the build was the load-bearing source of two `@angular/core`
	// instances co-existing in SSR after an HMR cycle). Without these
	// paths, the page-bundle rewrite block below is a no-op, server
	// bundles keep bare `@angular/*` specifiers, and Bun's node_modules
	// resolution gives one canonical instance per process.
	let angularServerVendorPaths = hmr
		? undefined
		: getAngularServerVendorPaths();
	// Production: dev pre-builds vendor in devBuild.ts; prod has no
	// equivalent step, so do it here. Build the linked Angular vendor
	// (browser + server targets) ahead of the main bundle pass so
	// `rewriteImports` has a populated path map. linkerJitMode=false
	// because user pages are AOT-compiled in prod and have
	// `ɵcmp.dependencies` baked in — keeping NgModule.declarations
	// would just be dead bytes.
	if (!hmr && angularDir) {
		// The islands registry's folder too: a package an Angular island
		// imports (`@absolutejs/absolute/angular/components`, an `ngx-*`
		// library) needs its linked server copy as much as one a page
		// imports, or the island's server render loads it from
		// node_modules with a second Angular (core/angularServerModule.ts).
		const angularSourceDirs = [
			angularDir,
			reactDir,
			svelteDir,
			vueDir,
			htmlDir,
			htmxDir,
			islandRegistryPath ? dirname(islandRegistryPath) : undefined
		].filter((dir): dir is string => Boolean(dir));
		const {
			buildAngularVendor,
			buildAngularServerVendor,
			computeAngularVendorPathsAsync,
			computeAngularServerVendorPathsAsync
		} = await import('../build/buildAngularVendor');

		[angularVendorPaths, angularServerVendorPaths] = await Promise.all([
			computeAngularVendorPathsAsync(
				angularSourceDirs,
				/* linkerJitMode */ false
			),
			computeAngularServerVendorPathsAsync(
				buildPath,
				angularSourceDirs,
				/* linkerJitMode */ false
			)
		]);
		setAngularVendorPaths(angularVendorPaths);
		setAngularServerVendorPaths(angularServerVendorPaths);

		// Release the Angular compiler's temporary graphs before the browser
		// and server linkers allocate their bundles in parallel.
		if (!isDev) Bun.gc(true);

		await Promise.all([
			tracePhase('vendor/angular-client', () =>
				buildAngularVendor(
					buildPath,
					angularSourceDirs,
					/* linkerJitMode */ false,
					[]
				)
			),
			tracePhase('vendor/angular-server', () =>
				buildAngularServerVendor(
					buildPath,
					angularSourceDirs,
					/* linkerJitMode */ false
				)
			)
		]);

		// `getAngularDeps` reads ABSOLUTE_BUILD_DIR to find the server
		// vendor at runtime. The CLI's `start` script sets this for the
		// production server, but if `build()` is invoked directly without
		// going through `start`, we still want the runtime to find vendor.
		process.env.ABSOLUTE_BUILD_DIR ??= buildPath;
	}
	let vueVendorPaths = getVueVendorPaths();
	if (!vueVendorPaths && hmr && vueDir) {
		const { computeVueVendorPaths } =
			await import('../build/buildVueVendor');
		vueVendorPaths = computeVueVendorPaths();
		setVueVendorPaths(vueVendorPaths);
	}
	// Production: build the Vue vendor so Vue is externalized + shared (one
	// instance across host page and Vue island bundles), not inlined per bundle.
	if (!hmr && vueDir) {
		const { buildVueVendor, computeVueVendorPaths } =
			await import('../build/buildVueVendor');
		await tracePhase('vendor/vue', () => buildVueVendor(buildPath));
		vueVendorPaths = computeVueVendorPaths();
		setVueVendorPaths(vueVendorPaths);
	}
	let svelteVendorPaths = getSvelteVendorPaths();
	if (!svelteVendorPaths && hmr && svelteDir) {
		const { computeSvelteVendorPaths } =
			await import('../build/buildSvelteVendor');
		svelteVendorPaths = computeSvelteVendorPaths();
		setSvelteVendorPaths(svelteVendorPaths);
	}
	// Production: build the Svelte vendor so the Svelte client runtime is
	// externalized + shared (one instance across host page and Svelte island
	// bundles), not inlined — duplicated runtimes break Svelte 5 hydration
	// (`Cannot read properties of null (reading 'nodes')`).
	if (!hmr && svelteDir) {
		const { buildSvelteVendor, computeSvelteVendorPaths } =
			await import('../build/buildSvelteVendor');
		await tracePhase('vendor/svelte', () => buildSvelteVendor(buildPath));
		svelteVendorPaths = computeSvelteVendorPaths();
		setSvelteVendorPaths(svelteVendorPaths);
	}
	const depVendorPaths =
		hmr && globalThis.__depVendorPaths ? globalThis.__depVendorPaths : {};
	const reactExternalPaths: Record<string, string> = {
		...(vendorPaths ?? {}),
		...depVendorPaths
	};
	// The React pass has always left every framework runtime bare; with
	// splitting always on there, each one stays inside its lazy hydrator
	// chunk, so React bundles never inline an unconfigured framework.
	const optionalFrameworkClientExternals = buildServerBundleExternals();
	const nonReactExternalPaths: Record<string, string> = {
		...reactExternalPaths,
		...(angularVendorPaths ?? {}),
		...(vueVendorPaths ?? {}),
		...(svelteVendorPaths ?? {})
	};
	// Every other browser pass (non-React pages, workers, islands) can reach
	// `@absolutejs/absolute/client`, whose lazy island hydrators import each
	// framework's runtime. Frameworks the project neither configures nor
	// installs resolve to throwing stubs instead of failing the pass with
	// "Could not resolve" — see src/build/missingClientFrameworks.ts.
	const missingClientFrameworkPlugin = createMissingClientFrameworkPlugin(
		resolveMissingClientFrameworks({
			configured: {
				angular: angularDir,
				react: reactDir,
				svelte: svelteDir,
				vue: vueDir
			},
			projectRoot
		})
	);
	const missingClientFrameworkPlugins = missingClientFrameworkPlugin
		? [missingClientFrameworkPlugin]
		: [];
	/* The server/client boundary, on every BROWSER pass and none of the
	 * others: a module marked `@absolutejs/absolute/server-only` fails the
	 * pass that resolved it, and an unguarded `process.env.X` in the
	 * project's own client code is reported instead of left to throw
	 * `ReferenceError: process is not defined` in a visitor's browser.
	 * See src/build/clientServerBoundary.ts for why dev warns rather than
	 * failing the pass. */
	const clientProcessEnvMode = resolveClientProcessEnvMode(
		clientBoundary?.processEnv,
		hmr
	);
	// An imported image, font or media file is its URL, the same in every
	// pass (build/assetUrlPlugin.ts).
	const assetUrlPlugin = createAssetUrlPlugin(
		buildPath,
		svgComponentDirectories
	);
	const clientBoundaryPlugins = (define: Record<string, string>) => [
		createServerOnlyPlugin(projectRoot),
		assetUrlPlugin,
		...(clientProcessEnvMode === 'off'
			? []
			: [
					createClientProcessEnvPlugin({
						define,
						generatedRoot,
						mode: clientProcessEnvMode,
						projectRoot
					})
				])
	];
	// Third-party Angular libraries (ngx-markdown, ngx-datatable, etc.)
	// ship `ɵɵngDeclare*` partials and need linker processing — they're
	// detected by `collectTransitiveAngularSpecs` and get a vendor/server
	// bundle built for them. Without externalizing here, Bun INLINES them
	// into every page bundle that imports `provideMarkdown` (or similar)
	// transitively. The SSR runtime then loads two distinct copies — one
	// inlined per page, one from node_modules (or the server vendor) —
	// and the duplicate `MarkdownComponent` class definitions produce
	// NG0912 component-id collisions on first SSR render. Externalizing
	// keeps the bare specifier intact so dev resolves through
	// node_modules (one canonical instance) and prod's `rewriteImports`
	// retargets to the linked server-vendor file.
	// Shared with the dev bundle rebuilds (src/build/serverExternals.ts) so a
	// single-framework project's SSR rebuild doesn't fail resolving the other
	// frameworks' runtimes — see that module for per-entry rationale.
	const serverBuildExternals = buildServerBundleExternals(angularVendorPaths);

	// Svelte-aware libraries (svelte-routing, svelte-spa-router, etc.)
	// publish their entry only under custom export conditions like
	// `"svelte"` and `"main"`. Without honoring those, Bun's resolver
	// fails outright with "Could not resolve" because none of the
	// standard import/require/default conditions match. Vite's official
	// Svelte plugin sets these for the same reason — it's the convention
	// the Svelte ecosystem expects.
	const svelteResolveConditions: string[] | undefined = svelteDir
		? ['svelte', 'main']
		: undefined;

	const htmlScriptPlugin = hmr
		? createHTMLScriptHMRPlugin(htmlDir, htmxDir)
		: undefined;
	// Bun's reactFastRefresh injects a bare `react-refresh/runtime` import into
	// every component. It's externalized via reactExternalPaths (built as a
	// stable vendor file from the copy shipped in this package) and rewritten
	// to its /react/vendor URL by rewriteReactImports — the same treatment as
	// react/react-dom. Resolve-and-bundling it instead (with splitting:true)
	// hoisted the runtime's `register` binding into a shared chunk that Bun
	// failed to re-link on incremental rebuilds, leaving a dangling
	// `export_register` reference that crashed the app (issue #38).
	const reactBuildConfig: Parameters<typeof bunBuild>[0] | undefined =
		reactClientEntryPoints.length > 0
			? mergeBunBuildConfig(
					{
						banner: clientBanner,
						define: clientDefine,
						...resolveBrowserBuildMode(isDev, hmr),
						entrypoints: reactClientEntryPoints,
						external: [
							...new Set([
								...Object.keys(reactExternalPaths),
								...optionalFrameworkClientExternals
							])
						],
						format: 'esm',
						// Read by sharedEntryStyles: which stylesheet each page uses.
						metafile: true,
						minify: !isDev,
						naming: `[dir]/[name].[hash].[ext]`,
						outdir: buildPath,
						...(hmr ? { jsx: { development: true } } : {}),
						plugins: [
							...clientBoundaryPlugins(clientDefine),
							...missingReactRouterPlugins,
							stylePreprocessorPlugin,
							...islandRegistryPlugins,
							// Last: the plugins above only read or resolve.
							createRoutePagesPlugin({
								compileReact: true,
								...(hmr && sourceLocationsEnabled()
									? { sourceLocationsRoot: projectRoot }
									: {}),
								stripRegions: true
							})
						],
						root: clientRoot,
						sourcemap: resolveClientSourcemap(sourcemaps, isDev),
						splitting: true,
						target: 'browser',
						throw: false
					},
					resolveBunBuildOverride(bunBuildConfig, 'reactClient')
				)
			: undefined;

	// Remove old hashed indexes before bundling so stale files
	// from previous builds don't accumulate in dist/.
	if (reactDir && reactClientEntryPoints.length > 0) {
		rmSync(join(buildPath, 'react', 'generated', 'indexes'), {
			force: true,
			recursive: true
		});
	}
	if (reactDir && clientModules && !isIncremental && clientRoot) {
		rmSync(join(buildPath, relative(clientRoot, clientModuleStubDir)), {
			force: true,
			recursive: true
		});
	}
	if (angularDir && angularClientPaths.length > 0) {
		rmSync(join(buildPath, 'angular', 'indexes'), {
			force: true,
			recursive: true
		});
	}
	if (islandClientEntryPoints.length > 0) {
		rmSync(join(buildPath, 'islands'), {
			force: true,
			recursive: true
		});
	}

	const bundlePhase: BuildTracePhase = (name, run, metadata) =>
		limitBundler(() => tracePhase(name, run, metadata));
	// Run the Bun.build passes in parallel — they write to different
	// directories and have independent entry points.
	const [
		serverResult,
		reactClientResult,
		nonReactClientResult,
		workerClientResult,
		islandClientResult,
		globalCssResult,
		vueCssResult
	] = await settleBuildPasses([
		serverEntryPoints.length > 0
			? bundlePhase('bun/server', () =>
					buildForgivingMissingExports(
						mergeBunBuildConfig(
							{
								conditions: svelteResolveConditions,
								define: serverDefine,
								entrypoints: serverEntryPoints,
								external: serverBuildExternals,
								format: 'esm',
								naming: `[dir]/[name].[hash].[ext]`,
								outdir: serverOutDir,
								plugins: [
									assetUrlPlugin,
									...missingReactRouterPlugins,
									...devServerExternalsPlugins,
									stylePreprocessorPlugin,
									...islandRegistryPlugins,
									...(serverOutDir
										? [
												createExternalAssetPlugin(
													serverOutDir,
													allFrameworkDirs
												)
											]
										: []),
									createBunStringRawUnicodePlugin()
								],
								root: serverRoot,
								// Inline sourcemaps + post-build chain so
								// SSR error stacks map back to the .vue /
								// .svelte source in dev and production
								// (see docs/BUN_SOURCEMAP_CHAIN_BUG.md).
								// These bundles are server-only; production
								// static serving excludes them
								// (serverOnlyStaticFiles.ts).
								sourcemap: 'inline',
								target: 'bun',
								throw: false,
								...projectTsconfig()
							},
							resolveBunBuildOverride(bunBuildConfig, 'server')
						)
					)
				)
			: Promise.resolve(undefined),
		reactBuildConfig
			? bundlePhase('bun/react-client', () =>
					buildForgivingMissingExports(reactBuildConfig)
				)
			: Promise.resolve(undefined),
		nonReactClientEntryPoints.length > 0
			? bundlePhase('bun/non-react-client', () =>
					buildForgivingMissingExports(
						mergeBunBuildConfig(
							{
								banner: clientBanner,
								conditions: svelteResolveConditions,
								define: clientDefineWithVue,
								...resolveBrowserBuildMode(isDev),
								entrypoints: nonReactClientEntryPoints,
								external: Object.keys(nonReactExternalPaths),
								format: 'esm',
								minify: !isDev,
								naming: `[dir]/[name].[hash].[ext]`,
								outdir: buildPath,
								plugins: [
									...clientBoundaryPlugins(
										clientDefineWithVue
									),
									...missingReactRouterPlugins,
									...missingClientFrameworkPlugins,
									stylePreprocessorPlugin,
									...islandRegistryPlugins,
									...(angularDir && hmr
										? [
												createAngularHmrInjectionPlugin(
													{
														generatedAngularRoot:
															getFrameworkGeneratedDir(
																'angular',
																projectRoot
															),
														projectRoot,
														userAngularRoot:
															angularDir
													}
												)
											]
										: []),
									...(angularDir
										? [createAngularLinkerPlugin(hmr)]
										: []),
									...(htmlScriptPlugin
										? [htmlScriptPlugin]
										: [])
								],
								root: clientRoot,
								sourcemap: resolveClientSourcemap(
									sourcemaps,
									isDev
								),
								// Split in dev too: without shared chunks every
								// page entry (index + client bundle) re-emits
								// the whole component graph, and each
								// post-processing pass re-reads those bytes.
								// Shared `chunk-*.js` files get manifest keys
								// (`ChunkXxxx`) and are served from the dev
								// asset store exactly as in production.
								splitting: true,
								target: 'browser',
								throw: false,
								...projectTsconfig()
							},
							resolveBunBuildOverride(
								bunBuildConfig,
								'nonReactClient'
							)
						)
					)
				)
			: Promise.resolve(undefined),
		urlReferencedFiles.length > 0
			? bundlePhase('bun/worker-client', () =>
					buildForgivingMissingExports(
						mergeBunBuildConfig(
							{
								conditions: svelteResolveConditions,
								define: clientDefine,
								...resolveBrowserBuildMode(isDev),
								entrypoints: urlReferencedFiles,
								external: Object.keys(nonReactExternalPaths),
								format: 'esm',
								minify: !isDev,
								naming: `[dir]/[name].[hash].[ext]`,
								outdir: buildPath,
								plugins: [
									...clientBoundaryPlugins(clientDefine),
									...missingClientFrameworkPlugins,
									stylePreprocessorPlugin
								],
								root: workerClientRoot,
								sourcemap: resolveClientSourcemap(
									sourcemaps,
									isDev
								),
								splitting: !isDev,
								target: 'browser',
								throw: false,
								...projectTsconfig()
							},
							resolveBunBuildOverride(
								bunBuildConfig,
								'nonReactClient'
							)
						)
					)
				)
			: Promise.resolve(undefined),
		islandClientEntryPoints.length > 0
			? bundlePhase('bun/island-client', () =>
					buildForgivingMissingExports(
						mergeBunBuildConfig(
							{
								banner: clientBanner,
								conditions: svelteResolveConditions,
								define: clientDefineWithVue,
								// Preserve hook state when refreshing React islands.
								...resolveBrowserBuildMode(isDev, hmr),
								entrypoints: islandClientEntryPoints,
								external: Object.keys(nonReactExternalPaths),
								format: 'esm',
								minify: !isDev,
								naming: `[dir]/[name].[hash].[ext]`,
								outdir: buildPath,
								plugins: [
									...clientBoundaryPlugins(
										clientDefineWithVue
									),
									...missingReactRouterPlugins,
									...missingClientFrameworkPlugins,
									stylePreprocessorPlugin,
									...islandRegistryPlugins,
									createReactCompilerPlugin(),
									...(angularDir && hmr
										? [
												createAngularHmrInjectionPlugin(
													{
														generatedAngularRoot:
															getFrameworkGeneratedDir(
																'angular',
																projectRoot
															),
														projectRoot,
														userAngularRoot:
															angularDir
													}
												)
											]
										: []),
									...(angularDir
										? [createAngularLinkerPlugin(hmr)]
										: [])
								],
								root: islandEntryResult.generatedRoot,
								sourcemap: resolveClientSourcemap(
									sourcemaps,
									isDev
								),
								splitting: !isDev,
								target: 'browser',
								throw: false,
								...projectTsconfig()
							},
							resolveBunBuildOverride(
								bunBuildConfig,
								'islandClient'
							)
						)
					)
				)
			: Promise.resolve(undefined),
		globalCssEntries.length > 0
			? bundlePhase('bun/global-css', () =>
					bunBuild(
						mergeBunBuildConfig(
							{
								entrypoints: globalCssEntries,
								naming: `[dir]/[name].[hash].[ext]`,
								outdir: stylesDir
									? join(buildPath, basename(stylesDir))
									: buildPath,
								plugins: [stylePreprocessorPlugin],
								root: stylesDir || clientRoot,
								target: 'browser',
								throw: false
							},
							resolveBunBuildOverride(bunBuildConfig, 'globalCss')
						)
					)
				)
			: Promise.resolve(undefined),
		vueCssPaths.length > 0
			? bundlePhase('bun/vue-css', () =>
					bunBuild(
						mergeBunBuildConfig(
							{
								entrypoints: vueCssPaths,
								naming: `[name].[hash].[ext]`,
								outdir: join(
									buildPath,
									assetsPath
										? basename(assetsPath)
										: 'assets',
									'css'
								),
								target: 'browser',
								throw: false
							},
							resolveBunBuildOverride(bunBuildConfig, 'vueCss')
						)
					)
				)
			: Promise.resolve(undefined)
	]);

	const serverLogs = serverResult?.logs ?? [];
	const serverOutputs = serverResult?.outputs ?? [];

	/* Dev resilience: a single failed bundling pass (a bad CSS `@import`,
	 * a broken component import) must NOT abort the whole build. In dev we
	 * record the failure and keep going, so `generateManifest` below still
	 * runs over the passes that succeeded (merged over `baseManifest`) and
	 * every unaffected route keeps serving. Gated on `hmr` (injectHMR),
	 * which is set by every dev/HMR build path and never by `absolute
	 * build` — so production keeps the original fail-hard behaviour
	 * (`extractBuildError` throws / exits) regardless of ambient
	 * NODE_ENV. */
	const passErrors: BuildPassError[] = [];
	const handlePassFailure = (
		logs: (BuildMessage | ResolveMessage)[],
		pass: string,
		label: string
	) => {
		if (hmr) {
			passErrors.push(
				buildPassError(logs, pass, label, frameworkNames, isIncremental)
			);

			return;
		}
		extractBuildError(logs, pass, label, frameworkNames, isIncremental);
	};

	// Server sourcemap chain (docs/BUN_SOURCEMAP_CHAIN_BUG.md). Bun.build
	// emits a map from the final bundle back to the per-framework
	// intermediate (e.g. compileVue's .absolutejs/generated/vue/.../X.js
	// which carries its own inline map to the .vue source) but does
	// not chain through it. Post-process here so SSR error stacks
	// resolve to the user's source files, in production too.
	if (serverResult?.success) {
		const { chainBundleInlineSourcemaps } =
			await import('../build/chainInlineSourcemaps');
		const serverBundlePaths = serverOutputs
			.map((out) => out.path)
			.filter((path) => path.endsWith('.js'));
		await tracePhase(
			'postprocess/server-sourcemap-chain',
			() => chainBundleInlineSourcemaps(serverBundlePaths),
			{ bundles: serverBundlePaths.length }
		);
	}

	// Production EXTERNAL client source maps (`sourcemaps: 'external'`): chain
	// each `.js.map` back to original `.vue`/`.ts` source, then move it OUT of
	// the served build dir into a private `sourcemaps/` dir and strip the
	// `sourceMappingURL` comment from the shipped JS — so source is NOT publicly
	// exposed, and a server-side symbolicator (e.g. @absolutejs/errors) reads the
	// private maps keyed by the JS file's basename.
	if (!isDev && resolveClientSourcemap(sourcemaps, isDev) === 'external') {
		const { chainExternalSourcemap } =
			await import('../build/chainInlineSourcemaps');
		const sourcemapDir = join(projectRoot, 'sourcemaps');
		mkdirSync(sourcemapDir, { recursive: true });
		const mapFiles = readdirSync(buildPath, {
			encoding: 'utf8',
			recursive: true
		})
			.filter(
				(entry) =>
					entry.endsWith('.js.map') && !entry.includes('node_modules')
			)
			.map((entry) => join(buildPath, entry));
		await tracePhase(
			'postprocess/client-sourcemap-chain',
			() => {
				for (const mapPath of mapFiles) {
					chainExternalSourcemap(mapPath);
					renameSync(mapPath, join(sourcemapDir, basename(mapPath)));
					const jsPath = mapPath.slice(0, -4); // drop ".map"
					try {
						const javascript = readFileSync(
							jsPath,
							'utf-8'
						).replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/, '\n');
						writeFileSync(jsPath, javascript);
					} catch {
						// best-effort — a missing/locked JS file must not fail the build
					}
				}
			},
			{ maps: mapFiles.length }
		);
		console.info(
			`[absolute] sourcemaps: chained + privatized ${mapFiles.length} client maps → ${relative(projectRoot, sourcemapDir)}/`
		);
	}

	if (serverResult && !serverResult.success && serverLogs.length > 0) {
		handlePassFailure(serverLogs, 'server', 'Server');
	}

	const reactClientLogs = reactClientResult?.logs ?? [];
	const reactClientOutputs = reactClientResult?.outputs ?? [];

	if (
		reactClientResult &&
		!reactClientResult.success &&
		reactClientLogs.length > 0
	) {
		handlePassFailure(reactClientLogs, 'react-client', 'React client');
	}

	const reactClientOutputPaths = reactClientOutputs.map(
		(artifact) => artifact.path
	);

	const nonReactClientLogs = [
		...(nonReactClientResult?.logs ?? []),
		...(workerClientResult?.logs ?? [])
	];
	const nonReactClientOutputs = [
		...(nonReactClientResult?.outputs ?? []),
		...(workerClientResult?.outputs ?? [])
	];
	const nonReactClientOutputPaths = nonReactClientOutputs.map(
		(artifact) => artifact.path
	);
	const islandClientLogs = islandClientResult?.logs ?? [];
	const islandClientOutputs = islandClientResult?.outputs ?? [];
	/* The published client runtime is a split bundle whose per-framework
	 * hydrators load through a computed `import(map[i])`, which Bun cannot
	 * follow when it bundles a bootstrap that imports the runtime. Copy
	 * those chunks in so the specifiers inside that map resolve, and let
	 * them through the island rewrite below — they carry bare framework
	 * specifiers a browser cannot resolve. See build/islandRuntimeChunks.ts;
	 * without this an island on a static HTML or HTMX page never hydrates. */
	const islandRuntimeChunkPaths =
		islandClientResult?.success === true
			? copyClientRuntimeChunks(
					join(buildPath, 'islands'),
					// Only the frameworks this app configures have a vendor
					// path to rewrite a hydrator chunk's bare imports to.
					[
						...(angularDir ? ['angular'] : []),
						...(reactDir ? ['react'] : []),
						...(svelteDir ? ['svelte'] : []),
						...(vueDir ? ['vue'] : [])
					]
				)
			: [];
	const islandClientOutputPaths = [
		...islandClientOutputs.map((artifact) => artifact.path),
		...islandRuntimeChunkPaths
	];

	if (
		((nonReactClientResult && !nonReactClientResult.success) ||
			(workerClientResult && !workerClientResult.success)) &&
		nonReactClientLogs.length > 0
	) {
		handlePassFailure(
			nonReactClientLogs,
			'non-react-client',
			'Non-React client'
		);
	}
	if (
		islandClientResult &&
		!islandClientResult.success &&
		islandClientLogs.length > 0
	) {
		handlePassFailure(islandClientLogs, 'island-client', 'Island client');
	}

	// Post-process every client output in ONE read/mask/write pass
	// (`rewriteClientOutputs`), families in the order the standalone passes
	// ran: bare React + dep specifiers → /vendor/*.js paths (using
	// reactExternalPaths — just `vendorPaths` would leak bare specifiers like
	// `@react-spring/web` into page bundles and crash hydration), then the
	// dev-only $RefreshReg$/$RefreshSig$ stubs, then bare Angular/Vue/Svelte
	// specifiers → vendor paths, then `new URL('./path', import.meta.url)`
	// worker references → /@src/ URLs in dev (so workers resolve through the
	// module server) or the hashed output path in prod. Groups run one after
	// another so a chunk path emitted by two passes is never rewritten twice
	// at once; files within a group run in parallel.
	const allNonReactVendorPaths: Record<string, string> = {
		...depVendorPaths,
		...(angularVendorPaths ?? {}),
		...(vueVendorPaths ?? {}),
		...(svelteVendorPaths ?? {})
	};
	const allIslandVendorPaths: Record<string, string> = {
		...reactExternalPaths,
		...allNonReactVendorPaths
	};
	const urlFileMap =
		urlReferencedFiles.length > 0
			? buildUrlFileMap(
					urlReferencedFiles,
					hmr,
					projectRoot,
					buildPath,
					nonReactClientOutputs
				)
			: undefined;
	const clientRewriteStats: ClientRewriteStats = {
		files: 0,
		rewritten: 0
	};
	const rewriteClientGroups = async () => {
		await rewriteClientOutputs(
			reactClientOutputPaths,
			{
				bufferGlobal: true,
				reactPaths: reactExternalPaths,
				refreshGlobals: hmr,
				urlFileMap
			},
			clientRewriteStats
		);
		await rewriteClientOutputs(
			nonReactClientOutputPaths,
			{
				bufferGlobal: true,
				reactPaths: nonReactExternalPaths,
				refreshGlobals: hmr,
				urlFileMap,
				vendorPaths: allNonReactVendorPaths
			},
			clientRewriteStats
		);
		await rewriteClientOutputs(
			islandClientOutputPaths,
			{
				bufferGlobal: true,
				reactPaths: nonReactExternalPaths,
				refreshGlobals: hmr,
				vendorPaths: allIslandVendorPaths
			},
			clientRewriteStats
		);
	};
	await tracePhase(
		'postprocess/client-rewrite',
		rewriteClientGroups,
		clientRewriteStats
	);
	// An output that names Node's `Buffer` now imports the browser one
	// (build/bufferGlobal.ts), as Next's client bundle provides it.
	if ((clientRewriteStats.buffer ?? 0) > 0)
		await writeBufferGlobal(buildPath, !isDev);

	// Production guardrail: every browser chunk (app entries, shared/split
	// chunks, and the React vendor files) must have its bare React specifiers
	// vendored. Fail the build if any survive — a single un-vendored chunk
	// silently breaks hydration. Skipped for HMR/dev builds (served via the
	// dev module server, not as static chunks).
	if (!hmr) {
		const reactVendorDir = join(buildPath, 'react', 'vendor');
		const vendorChunkPaths = existsSync(reactVendorDir)
			? [
					...new Glob('**/*.js').scanSync({
						absolute: true,
						cwd: reactVendorDir
					})
				]
			: [];
		verifyBrowserImportsVendored([
			...reactClientOutputPaths,
			...nonReactClientOutputPaths,
			...islandClientOutputPaths,
			...vendorChunkPaths
		]);
	}

	// Server-side: rewrite bare @angular/* specifiers in SSR outputs to
	// absolute paths under build/angular/vendor/server/. This ensures every
	// page bundle (and the absolutejs runtime, via getAngularDeps) imports
	// the same fully-linked Angular files — single instance, no NG0201,
	// no @angular/compiler at runtime in AOT mode. Skipped in dev mode
	// (§1.1) — `angularServerVendorPaths` is not set there, so the gate
	// is false and this whole block is a no-op.
	if (
		serverOutputs.length > 0 &&
		angularServerVendorPaths &&
		Object.keys(angularServerVendorPaths).length > 0
	) {
		const { rewriteBuildOutputsWith } =
			await import('../build/rewriteImportsPlugin');
		// Each server output sits at a different depth in the build tree
		// (e.g. `angular/generated/pages/X.js` vs `vue/generated/server/.../X.js`).
		// Compute the relative path from each artifact to the vendor file so
		// the rewritten import survives the build dir being relocated at
		// runtime — required by the `compile` standalone executable, which
		// extracts all assets into a fresh runtimeDir on first launch.
		await tracePhase('postprocess/server-angular-vendor-imports', () =>
			rewriteBuildOutputsWith(serverOutputs, (artifact) => {
				const fileDir = dirname(artifact.path);
				const relativePaths: Record<string, string> = {};
				for (const [specifier, absolute] of Object.entries(
					angularServerVendorPaths
				)) {
					const rel = relative(fileDir, absolute);
					relativePaths[specifier] = rel.startsWith('.')
						? rel
						: `./${rel}`;
				}

				return relativePaths;
			})
		);
	}

	// `angular.localize`: a translated copy of each server module that
	// uses `$localize`, per locale, beside it (angular/localize.ts). Dev
	// writes them when a locale first asks.
	const localizedServerPaths =
		!hmr && serverResult?.success && isAngularLocalizeEnabled()
			? await tracePhase('postprocess/angular-localize', () =>
					localizeAngularServerOutputs(
						serverOutputs.map((artifact) => artifact.path)
					)
				)
			: [];

	// §3.4 SSR Angular core multi-instance guardrail.
	// `NG0203` — and all the "two `currentInjector` globals" weirdness
	// it implies — happens when the SSR runtime ends up with more
	// than one `@angular/core` module instance. The §1.1 fix pinned
	// to a single resolution path; this check is the build-time
	// guardrail so a future regression (a new vendor build, a config
	// drift, mixed strategies) fails CI instead of producing
	// `Failed to resolve injector` at request time.
	if (serverOutputs.length > 0 && angularDir) {
		await tracePhase('verify/angular-core-uniqueness', () =>
			verifyAngularCoreUniqueness(
				serverOutputs,
				serverOutDir,
				escalateWarnings
			)
		);
	}

	const cssLogs: (BuildMessage | ResolveMessage)[] = [
		...(globalCssResult?.logs ?? []),
		...(vueCssResult?.logs ?? [])
	];
	const cssOutputs: BuildArtifact[] = [
		...(globalCssResult?.outputs ?? []),
		...(vueCssResult?.outputs ?? [])
	];

	if (
		globalCssResult &&
		!globalCssResult.success &&
		globalCssResult.logs.length > 0
	) {
		handlePassFailure(globalCssResult.logs, 'global-css', 'Global CSS');
	}

	if (vueCssResult && !vueCssResult.success && vueCssResult.logs.length > 0) {
		handlePassFailure(vueCssResult.logs, 'vue-css', 'Vue CSS');
	}

	// In dev mode, inject composable state tracking into Vue bundled output
	// so the first HMR cycle can preserve ref values. With code splitting a
	// composable shared by several pages lives in a root-level `chunk-*.js`
	// rather than in each page bundle, so the pass also covers every chunk
	// the Vue outputs reach through their chunk imports.
	if (hmr && vueDirectory && vueDir) {
		const vueOutputPaths = nonReactClientOutputPaths.filter((path) =>
			path.includes('/vue/')
		);
		const chunkOutputPaths =
			nonReactClientOutputPaths.filter(isSharedChunkPath);
		const vueHmrTargets = collectVueHmrOutputPaths(
			vueOutputPaths,
			chunkOutputPaths
		);
		const moduleIdOptions: VueComposableModuleIdOptions = {
			generatedVueDir: getFrameworkGeneratedDir('vue', projectRoot),
			projectRoot,
			vueDir
		};
		await tracePhase(
			'postprocess/vue-hmr',
			() =>
				vueHmrTargets.forEach((outputPath) =>
					injectVueComposableTracking(outputPath, moduleIdOptions)
				),
			{
				chunks: vueHmrTargets.length - vueOutputPaths.length,
				files: vueHmrTargets.length
			}
		);
	}

	const allLogs = [
		...serverLogs,
		...reactClientLogs,
		...nonReactClientLogs,
		...islandClientLogs,
		...cssLogs
	];
	outputLogs(allLogs);

	const manifest: Record<string, string> = {
		...(options?.baseManifest || {}),
		...sharedEntryStyles(reactClientResult?.metafile),
		...generateManifest(
			[
				...serverOutputs,
				...reactClientOutputs,
				...nonReactClientOutputs,
				...islandClientOutputs,
				...cssOutputs
			],
			buildPath
		),
		...fontResult?.manifest
	};

	// The server injects the islands bootstrap by a reserved manifest key, so
	// a configured `islands.bootstrap` gets that key whatever its file name
	// (it otherwise only has its PascalCased name, e.g. `Bootstrap`).
	const configuredBootstrapOutput =
		islandBootstrapPath &&
		findBootstrapOutputPath({
			bootstrapPath: islandBootstrapPath,
			buildPath,
			outputs: nonReactClientOutputs,
			passRoot: clientRoot
		});
	if (configuredBootstrapOutput) {
		manifest[ISLAND_BOOTSTRAP_MANIFEST_KEY] = configuredBootstrapOutput;
	}

	// Server pages (Svelte, Vue, Angular) need absolute file paths for SSR
	// import(), not web-relative paths. Overwrite with absolute paths.
	// Skip co-emitted CSS — it already has its own `${Page}BundledCSS` key
	// from generateManifest and would otherwise clobber the JS entry.
	for (const artifact of serverOutputs) {
		if (extname(artifact.path) !== '.js') continue;
		const fileWithHash = basename(artifact.path);
		const [baseName] = fileWithHash.split(`.${artifact.hash}.`);
		if (!baseName) continue;
		manifest[toPascal(baseName)] = artifact.path;
	}

	// Per-page CSS sidecar: for each SSR JS output, write a sibling .css
	// containing the page's compiled scoped styles. handle*PageRequest
	// reads `${pagePath}.css` (sibling next to the SSR JS) at render time
	// and inlines it as a <style> block in the SSR head, so scoped style
	// rules are available on first paint and the chrome doesn't render
	// unstyled for a frame before the client bundle finishes loading.
	//
	// The Bun.build CSS passes already hash the CSS to `<name>.<hash>.ext`
	// in `build/assets/css/`. The naming convention links each output to
	// its origin via the `[name]` segment: Vue's CSS inputs are kebab-cased
	// `<page>-compiled.css` (from compileVue.ts:545), so the SSR JS output
	// `<PageName>.<jshash>.js` maps to CSS `<kebab(PageName)>-compiled.<csshash>.css`.
	// We don't rely on URL routing — the handler reads the FS sibling.
	// Extract the basename without hash. Bun's [name].[hash].[ext] outputs
	// have a `hash` field on the artifact, but it can be null for chunks/
	// non-entry outputs — fall back to a regex peel of `<name>.<8+chars>.<ext>`.
	const stripHash = (fileBase: string, hash: string | null) => {
		if (hash) {
			const tag = `.${hash}.`;
			const idx = fileBase.indexOf(tag);
			if (idx > 0) return fileBase.slice(0, idx);
		}
		// Generic peel: `<name>.<hash>.<ext>` where hash is 8+ alphanumerics
		const m = fileBase.match(/^(.+)\.[a-z0-9]{8,}\.[^.]+$/i);

		return m ? m[1] : null;
	};

	const cssByName = new Map<string, BuildArtifact>();
	for (const artifact of cssOutputs) {
		if (extname(artifact.path) !== '.css') continue;
		const cssName = stripHash(basename(artifact.path), artifact.hash);
		if (cssName) cssByName.set(cssName, artifact);
	}
	const fsPromises = await import('node:fs/promises');
	const siblingCssPaths: string[] = [];
	const serverJsByPascalName = new Map<string, BuildArtifact>();
	await Promise.all(
		serverOutputs.map(async (artifact) => {
			if (extname(artifact.path) !== '.js') return;
			const pascalName = stripHash(
				basename(artifact.path),
				artifact.hash
			);
			if (!pascalName) return;
			serverJsByPascalName.set(pascalName, artifact);
			// Vue convention. (Svelte/Angular wire up matching names from
			// their own compilers — extend this lookup as those land.)
			const cssArtifact = cssByName.get(
				`${toKebab(pascalName)}-compiled`
			);
			if (!cssArtifact) return;
			const siblingCssPath = artifact.path.replace(/\.js$/, '.css');
			await fsPromises.copyFile(cssArtifact.path, siblingCssPath);
			siblingCssPaths.push(siblingCssPath);
			// Register in manifest so cleanStaleAssets (in devBuild)
			// recognises the sibling as a live build artifact and doesn't
			// remove it on the next walk. Without this, hashed files not
			// in the manifest get unlinked.
			manifest[`${pascalName}Css`] = siblingCssPath;
		})
	);

	// SPA child-route CSS side manifest. For every Vue page that
	// registers `export const routes = defineRoutes([...])`, write
	// `<pagePath>.spa.json` next to the SSR JS. The Vue page handler
	// reads this at request time, matches the URL against the listed
	// routes, and inlines the matched child route's compiled CSS too —
	// otherwise a fresh nav to e.g. /portal/dashboard paints Dashboard's
	// markup unstyled until the lazy chunk lands. See
	// `utils/spaRouteCss.ts` for the runtime side.
	const spaSideManifestPaths: string[] = [];
	const spaManifestEntries =
		vueSpaRoutesBySource && vueSpaRoutesBySource.size > 0
			? await writeSpaSideManifests(
					vueSpaRoutesBySource,
					(pascalName) => serverJsByPascalName.get(pascalName)?.path
				)
			: {};
	for (const [key, sideManifestPath] of Object.entries(spaManifestEntries)) {
		manifest[key] = sideManifestPath;
		spaSideManifestPaths.push(sideManifestPath);
	}

	// Ember server bundles bypass the central serverOutputs pass — they're
	// already self-contained Bun.build outputs from compileEmber (which uses
	// its own resolver plugin to handle @ember/*/@glimmer/* transitive
	// imports — see EMBER_BANDAID #1). Register them in the manifest by
	// hand so `asset(manifest, 'EmberExample')` resolves to the absolute
	// path of the compiled server bundle.
	for (const serverPath of emberServerPaths) {
		const fileBase = basename(serverPath, '.js');
		manifest[toPascal(fileBase)] = serverPath;
	}

	// In dev with `skipAngularClientBundle`, no Bun.build artifact has
	// produced `${PageName}Index` manifest entries for Angular pages.
	// Populate them with `/@src/...` URLs to the on-disk hydration TS
	// files so the SSR `<script>import(URL)</script>` injection points
	// at moduleServer-served code that's always fresh.
	if (skipAngularClientBundle) {
		for (const clientPath of hydratedAngularClientPaths) {
			const fileBase = basename(clientPath, '.js');
			const relFromCwd = relative(projectRoot, clientPath).replace(
				/\\/g,
				'/'
			);
			manifest[`${toPascal(fileBase)}Index`] = `/@src/${relFromCwd}`;
		}
	}

	/* Same-basename pages across `htmlDirectory` and `htmxDirectory`
	 * (or a static page sharing its name with another framework's page)
	 * collide in `manifest[<basename>]`: whichever pipeline runs last
	 * wins, and every route that looks the key up serves that page. The
	 * key naming is public (`asset(manifest, 'Home')`), so a collision is
	 * a build error that names both files instead of a warning. */
	const manifestKeyCollisions: ManifestKeyCollision[] = [];
	const pageSources = new Map<string, string>();
	const recordManifestKey = (key: string, path: string, source: string) => {
		pageSources.set(path, source);
		const previous = manifest[key];
		// Convention files (error.html, not-found.html) may exist in both
		// directories by design; each directory's copy is used through the
		// conventions map, not by manifest key.
		if (previous && previous !== path && !isConventionFile(path)) {
			manifestKeyCollisions.push({
				key,
				next: source,
				previous: pageSources.get(previous) ?? previous
			});
		}
		manifest[key] = path;
	};

	const shouldCopyHtmx =
		!isIncremental ||
		normalizedIncrementalFiles?.some(
			(f) => f.includes('/htmx/') && f.endsWith('.html')
		);

	// Await the HMR client bundle that was started before the compile phase
	const hmrClientBundle = hmrClientBundlePromise
		? await hmrClientBundlePromise
		: null;

	const injectHMRIntoHTMLFile = (filePath: string, framework: string) => {
		if (!hmrClientBundle) return;
		let html = readFileSync(filePath, 'utf-8');
		if (html.includes('data-hmr-client')) return;
		// The page name lets the HMR client ignore updates for other pages:
		// every open tab hears every html-update / htmx-update.
		const pageName = JSON.stringify(basename(filePath)).replace(
			/</g,
			'\\u003c'
		);
		const tag =
			`<script>window.__HMR_FRAMEWORK__="${framework}";window.__HMR_PAGE__=${pageName};</script>` +
			`<script data-hmr-client>${hmrClientBundle}</script>`;
		const bodyClose = /<\/body\s*>/i.exec(html);
		html = bodyClose
			? html.slice(0, bodyClose.index) + tag + html.slice(bodyClose.index)
			: html + tag;
		writeFileSync(filePath, html);
	};

	/* One tree of static pages, copied and post-processed. Used for a
	 * framework's `pages/` and, when file routing is on, for its `routes/`
	 * — which is a SEPARATE output tree rather than pages renamed into
	 * `pages/`, because `<abs-include>` resolves against a page's SOURCE
	 * location (see `expandStaticPageIncludes`). Flattening a route into
	 * `pages/` would compute a source path that does not exist, and its
	 * includes would quietly expand to nothing. */
	const processStaticPageTree = async (
		framework: 'html' | 'htmx',
		sourceDir: string,
		outputDir: string,
		/* `*` does not cross a directory separator, so the long-standing
		 * `pages/` scan only ever saw the top level: a page in
		 * `pages/sub/x.html` is copied but never reaches the manifest, so
		 * `asset()` cannot find it. That is a separate gap and changing it
		 * here would add manifest keys to existing apps.
		 *
		 * A route tree has to recurse, because nesting is the whole point
		 * of it — `routes/(site)/handbook.html` and `routes/docs/intro.html`
		 * are the ordinary shapes. */
		pattern: string = PAGE_PATTERNS[framework]
	) => {
		/* An app may have `routes/` and no `pages/`, which file routing
		 * makes an ordinary shape — and `cpSync` throws ENOENT on a source
		 * that is not there, failing the whole build. */
		if (!existsSync(sourceDir)) return;
		mkdirSync(outputDir, { recursive: true });
		cpSync(sourceDir, outputDir, { force: true, recursive: true });
		// Includes first: everything below (asset paths, images, islands)
		// then sees the included markup too.
		await expandStaticPageIncludes(sourceDir, outputDir, pattern);

		// Every copy restores source URLs, including unrelated incremental builds.
		// Always resolve them against the merged manifest before serving the page.
		await updateAssetPaths(manifest, outputDir);
		if (fonts && fonts.injectHtml !== false)
			await injectFontTags(outputDir, fontAssets(manifest));
		await optimizeHtmlImages(outputDir);

		// Add the pages to the manifest (absolute paths for Bun.file())
		const pageFiles = await scanEntryPoints(outputDir, pattern);
		await transformStaticPagesWithIslands(islandRegistryPath, pageFiles);
		for (const pageFile of pageFiles) {
			if (hmr) injectHMRIntoHTMLFile(pageFile, framework);
			if (pwaArtifacts) {
				const source = readFileSync(pageFile, 'utf8');
				writeFileSync(pageFile, injectPwaBootstrapHtml(source));
			}
			if (vitalsArtifacts) {
				const source = readFileSync(pageFile, 'utf8');
				writeFileSync(pageFile, injectVitalsReporterHtml(source));
			}
			if (navigationAutoEnabled()) {
				const source = readFileSync(pageFile, 'utf8');
				writeFileSync(pageFile, injectNavigationScriptHtml(source));
			}
			const sourceFile = join(sourceDir, relative(outputDir, pageFile));
			/* A route is keyed by its flat page name, so `routes/about.html`
			 * and `pages/About.html` can coexist and two `about.html` files
			 * in different route folders do not claim one key. */
			recordManifestKey(
				fileRouteFor(sourceFile)?.name ?? basename(pageFile, '.html'),
				pageFile,
				sourceFile
			);
		}
	};

	/* Where a framework's static file routes are copied to. `isSingle` puts
	 * the one framework's pages at the build root, so its routes sit beside
	 * them rather than under a framework folder. */
	const staticRouteOutputDir = (frameworkDir: string) =>
		isSingle
			? join(buildPath, 'routes')
			: join(buildPath, basename(frameworkDir), 'routes');

	const processStaticFileRoutes = async (
		framework: 'html' | 'htmx',
		frameworkDir: string
	) => {
		const routesDir = fileRouteRootOf(framework);
		if (!routesDir || !existsSync(routesDir)) return;

		await processStaticPageTree(
			framework,
			routesDir,
			staticRouteOutputDir(frameworkDir),
			'**/*.html'
		);
	};

	// HTML + HTMX post-processing run in parallel (independent directories)
	const processHtmlPages = async () => {
		if (!(htmlDir && htmlPagesPath)) return;
		const outputHtmlPages = isSingle
			? join(buildPath, 'pages')
			: join(buildPath, basename(htmlDir), 'pages');

		await processStaticPageTree('html', htmlPagesPath, outputHtmlPages);
		await processStaticFileRoutes('html', htmlDir);
	};

	const processHtmxPages = async () => {
		if (!(htmxDir && htmxPagesPath)) return;
		const outputHtmxPages = isSingle
			? join(buildPath, 'pages')
			: join(buildPath, basename(htmxDir), 'pages');

		// The vendor copy happens once, before the trees are processed, so
		// a page's rewritten script URL has something to point at.
		if (shouldCopyHtmx) {
			const htmxDestDir = isSingle
				? buildPath
				: join(buildPath, basename(htmxDir));
			copyHtmxVendor(htmxDir, htmxDestDir);
		}

		// HTMX pages are also freshly copied on every incremental build.
		await processStaticPageTree('htmx', htmxPagesPath, outputHtmxPages);
		await processStaticFileRoutes('htmx', htmxDir);
	};

	// The HTML/HTMX convention copies (error.html, not-found.html,
	// loading.html) in build/conventions/ still carry their source-relative
	// stylesheet and script URLs, which 404 once served. Rewrite them to the
	// hashed assets the same way as the pages.
	const processStaticConventions = async () => {
		const conventionDirs = (['html', 'htmx'] as const)
			.filter((framework) => conventionsMap[framework])
			.map((framework) => join(buildPath, 'conventions', framework))
			.filter((dir) => existsSync(dir));
		await Promise.all(
			conventionDirs.map(async (dir) => {
				await updateAssetPaths(manifest, dir);
				if (fonts && fonts.injectHtml !== false)
					await injectFontTags(dir, fontAssets(manifest));
			})
		);
	};

	await Promise.all([
		tracePhase('postprocess/html-pages', processHtmlPages),
		tracePhase('postprocess/htmx-pages', processHtmxPages),
		tracePhase('postprocess/static-conventions', processStaticConventions)
	]);

	if (manifestKeyCollisions.length > 0) {
		const message = formatManifestKeyCollisions(
			manifestKeyCollisions,
			projectRoot
		);
		if (hmr) {
			logError('Manifest key collision', new Error(message));
			passErrors.push({
				file: manifestKeyCollisions[0]?.next,
				label: 'Manifest',
				message,
				pass: 'manifest'
			});
		} else {
			const collision = new Error(message);
			logError('Manifest key collision', collision);
			Object.assign(collision, { reported: true });

			throw collision;
		}
	}

	if (!isIncremental) {
		await tracePhase('cleanup/stale-outputs', () =>
			cleanStaleOutputs(
				buildPath,
				[
					...serverOutputs.map((a) => a.path),
					...localizedServerPaths,
					...reactClientOutputs.map((a) => a.path),
					...nonReactClientOutputs.map((a) => a.path),
					...islandClientOutputs.map((a) => a.path),
					...cssOutputs.map((a) => a.path),
					...siblingCssPaths,
					...spaSideManifestPaths,
					...conventionOutputPaths,
					...(fontResult?.outputPaths ?? [])
				],
				{ pruneRecorded: !hmr }
			)
		);
	}

	// In dev mode, copy source indexes to build dir before cleanup.
	// Rewrite relative page imports to absolute /@src/ paths since
	// the indexes are moved from src/frontend/indexes/ to build/_src_indexes/
	if (hmr) {
		await tracePhase('dev/copy-indexes', () =>
			copyDevIndexes({
				buildPath,
				reactIndexesPath,
				reactPagesPath,
				svelteDir,
				svelteEntries,
				sveltePagesPath,
				vueDir,
				vueEntries,
				vuePagesPath
			})
		);
	}

	await tracePhase('cleanup/generated', () =>
		cleanup({
			angularDir,
			// The dev module server and tiered Angular HMR both execute the
			// stable generated graph. An incremental dependency-only build can
			// legitimately have zero Angular client entries; deleting the graph
			// in that pass races a just-completed `angular:rebootstrap` and leaves
			// its page imports missing. Deleted source twins are already removed
			// precisely by rebuildTrigger's stale-generated cleanup.
			preserveAngularGenerated: hmr && angularDir !== undefined,
			reactDir,
			svelteDir,
			vueDir
		})
	);

	if (!isIncremental) {
		globalThis.__hmrBuildDuration = performance.now() - buildStart;
	}

	sendTelemetryEvent('build:complete', {
		durationMs: Math.round(performance.now() - buildStart),
		frameworks: frameworkNames,
		mode: mode ?? (isDev ? 'development' : 'production'),
		pwa: Boolean(pwa),
		pwaSync: Boolean(pwa?.sync)
	});

	const [reactSpaHosts, svelteSpaHosts, vueSpaHosts, angularSpaHosts] =
		await Promise.all([
			reactDir
				? import('../react/staticAnalyzeSpaRoutes').then((module) =>
						module.analyzeReactSpaRoutes(reactDir)
					)
				: [],
			svelteDir
				? import('../svelte/staticAnalyzeSpaRoutes').then((module) =>
						module.analyzeSvelteSpaRoutes(svelteDir)
					)
				: [],
			vueDir
				? import('../vue/staticAnalyzeSpaRoutes').then((module) =>
						module.analyzeVueSpaRoutes(vueDir)
					)
				: [],
			angularDir
				? import('../angular/staticAnalyzeSpaRoutes').then((module) =>
						module.analyzeAngularSpaRoutes(angularDir)
					)
				: []
		]);
	const spaRouteHosts = [
		...reactSpaHosts.map((host) => ({
			...host,
			framework: 'react' as const
		})),
		...svelteSpaHosts.map((host) => ({
			...host,
			framework: 'svelte' as const
		})),
		...vueSpaHosts.map((host) => ({
			...host,
			framework: 'vue' as const
		})),
		...angularSpaHosts.map((host) => ({
			...host,
			framework: 'angular' as const
		}))
	];
	setSpaRouteManifest(spaRouteHosts);
	// Dev reports edits to an Angular page's colocated `routes` export, so
	// it needs the pre-edit routes to diff against.
	const observedAngularHosts =
		isDev && angularDir
			? await import('../angular/staticAnalyzeSpaRoutes').then((module) =>
					module.analyzeAngularColocatedRoutes(angularDir)
				)
			: [];
	setObservedSpaRoutes(
		observedAngularHosts.map((host) => ({
			...host,
			framework: 'angular' as const
		}))
	);
	writeFileSync(
		join(buildPath, 'spa-routes.json'),
		JSON.stringify(spaRouteHosts, null, '\t')
	);

	// Skip manifest.json disk write during incremental (HMR) builds —
	// the in-memory manifest is authoritative and writing to disk on
	// every keystroke adds unnecessary I/O latency.
	if (isIncremental) {
		writeBuildTrace(buildPath);

		return {
			conventions: conventionsMap,
			errors: passErrors.length > 0 ? passErrors : undefined,
			fileGraph,
			manifest,
			pageEntries,
			tailwindChanged: tailwindResult?.cssChanged ?? false
		};
	}

	writeFileSync(
		join(buildPath, 'manifest.json'),
		JSON.stringify(manifest, null, '\t')
	);

	/* What each client entry will import, so a page can preload it.
	 *
	 * Computed here because it needs the finished manifest: the bundler's
	 * chunking decides the graph, and a specifier in the source does not
	 * say which chunk it lands in. A browser discovers that graph by
	 * walking it, so the modules an entry needs are round trips behind the
	 * HTML — measured on the example app, a React page's entry pulls in
	 * nine, none of which the page preloaded. */
	const { generateModulePreloadMap } = await import('../build/modulePreload');
	/* The manifest holds two kinds of value, which is easy to miss and was
	 * missed here first: a client entry is already a PUBLIC URL
	 * (`/.absolutejs/generated/react/indexes/Page.hash.js`), while a
	 * server output is an absolute filesystem path. Walking the former as
	 * though it were a path reads nothing and produces an empty map,
	 * which is exactly what the first version of this did. */
	const clientEntries = [...new Set(Object.values(manifest))].filter(
		(value) => value.endsWith('.js') && !value.startsWith(buildPath)
	);
	writeFileSync(
		join(buildPath, 'modulepreload.json'),
		JSON.stringify(
			generateModulePreloadMap(
				buildPath,
				clientEntries.map((url) => join(buildPath, url))
			)
		)
	);

	// One copy per imported image or font, its current content
	// (build/assetUrlPlugin.ts).
	pruneAssets(buildPath);

	// Every file the server pass wrote, so production static serving can
	// keep them off the public routes (serverOnlyStaticFiles.ts). Their
	// layout varies by framework and project shape, so the build lists
	// them rather than the server guessing from directory names.
	writeFileSync(
		join(buildPath, SERVER_OUTPUTS_FILE),
		JSON.stringify(
			[
				...serverOutputs.map((artifact) => artifact.path),
				...localizedServerPaths,
				...emberServerPaths
			]
				.map((path) => relative(buildPath, path).split(sep).join('/'))
				.filter((path) => !path.startsWith('..'))
		)
	);

	// Write convention files map (error/loading/not-found) if any exist
	if (Object.keys(conventionsMap).length > 0) {
		writeFileSync(
			join(buildPath, 'conventions.json'),
			JSON.stringify(conventionsMap, null, '\t')
		);
	}

	// Sitemap is a deterministic build artifact derived from a static
	// scan of project source for Elysia route registrations. Runs after
	// every other artifact is on disk so we can read the project tree in
	// a stable state; failure here is non-fatal (the build still
	// succeeds, we just log and move on).
	if (mode === 'production') {
		try {
			const routes = scanRouteRegistrations(projectRoot).map((r) => ({
				handlerSource: r.handlerSource,
				method: r.method,
				path: r.path
			}));
			const sitemapBaseUrl =
				sitemap?.baseUrl ?? `http://localhost:${DEFAULT_PORT}`;
			/* File routes are invisible to the registration scan above —
			 * `fileRoutes()` registers them at run time — so a project
			 * whose pages are all file routes had an empty sitemap. */
			const fileRoutePages = await fileRouteSitemapPages(
				{
					angularDirectory,
					fileRoutes,
					htmlDirectory,
					htmxDirectory,
					reactDirectory,
					svelteDirectory,
					vueDirectory
				},
				projectRoot
			);
			const localized = withConfigI18n(sitemap, i18n);
			const listed = await generateSitemap(
				routes,
				sitemapBaseUrl,
				buildPath,
				localized,
				{
					angularDirectory,
					fileRoutePaths: fileRoutePages.map((page) => page.path),
					reactDirectory,
					svelteDirectory,
					vueDirectory
				}
			);
			writeRobotsFile(robots, sitemap?.baseUrl, buildPath, publicPath);
			writeLlmsFile(
				llms,
				llmsPagesFrom(listed, fileRoutePages, {
					defaultLocale: localized?.i18n?.defaultLocale,
					...(sitemap?.baseUrl === undefined
						? { placeholderOrigin: sitemapBaseUrl }
						: {})
				}),
				sitemap?.baseUrl,
				buildPath,
				publicPath
			);
			/* Dead links, on the registration scan this block already
			 * paid for. That scan is the expensive half — it parses every
			 * `.ts` in the project — and collecting the links beside it
			 * costs about a twentieth as much, which is the only reason
			 * this is a build warning at all. Production only, for the
			 * same reason: a dev rebuild does not run the scan, and
			 * running it there would cost a second per rebuild to find
			 * what a production build or `absolute links` reports anyway. */
			const dead = auditLinks(
				{
					angularDirectory,
					fileRoutes,
					htmlDirectory,
					htmxDirectory,
					i18n,
					links,
					reactDirectory,
					svelteDirectory,
					vueDirectory
				},
				projectRoot,
				routes
			);
			const warning = deadLinkWarning(dead);
			if (warning) logWarn(warning);
			// A route renamed, and its translations left behind.
			const unserved = unservedPathnames(
				{
					angularDirectory,
					fileRoutes,
					htmlDirectory,
					htmxDirectory,
					i18n,
					reactDirectory,
					svelteDirectory,
					vueDirectory
				},
				projectRoot,
				routes
			);
			if (unserved.length > 0)
				logWarn(
					`i18n.pathnames translates ${unserved.length === 1 ? 'a path' : 'paths'} no route is registered at: ${unserved.join(', ')}`
				);
		} catch (err) {
			console.warn('[sitemap] Build-time generation failed:', err);
		}
	}

	// Text assets ship with brotli and gzip copies beside them, which the
	// production server sends to browsers that accept them.
	if (mode === 'production') {
		await tracePhase('compress/assets', () =>
			writePrecompressedAssets(buildPath, {
				cacheDirectory: join(
					projectRoot,
					'.absolutejs',
					'compile-cache',
					'compression'
				),
				concurrency: compressionConcurrency,
				ignorePatterns: productionStaticIgnorePatterns(
					buildPath,
					projectRoot
				),
				onProgress: traceEnabled
					? (progress) => {
							if (
								progress.completedFiles % 25 === 0 ||
								progress.completedFiles === progress.totalFiles
							)
								journal({
									...progress,
									event: 'compression-progress'
								});
						}
					: undefined
			})
		);
	}

	// Production builds don't need the persistent Tailwind compiler in
	// memory after the final write — release it. Dev / HMR builds keep
	// the compiler alive so subsequent rebuilds reuse its candidate cache.
	if (tailwind && mode === 'production') {
		disposeTailwindCompiler(tailwind.input);
	}

	writeBuildTrace(buildPath);

	return {
		conventions: conventionsMap,
		errors: passErrors.length > 0 ? passErrors : undefined,
		fileGraph,
		manifest,
		pageEntries,
		tailwindChanged: tailwindResult?.cssChanged ?? false
	};
};

/* Bun.build reads `tsconfig` from Bun 1.4.3 on (earlier it ignored the option)
 * and fails the build when the file is missing. Name the project's tsconfig only
 * when there is one; otherwise Bun finds the nearest one itself, as before. */
const projectTsconfig = () =>
	existsSync(resolve('tsconfig.json')) ? { tsconfig: './tsconfig.json' } : {};

export const build = async (config: BuildConfig) => {
	const projectRoot = cwd();
	const buildPath = validateSafePath(
		config.buildDirectory ?? 'build',
		projectRoot
	);

	return withBuildDirectoryLock(buildPath, async () => {
		// The manifest-key declaration that types `asset(manifest, key)`,
		// derived from the source tree (not from this build's output, which
		// in dev holds only the pages built so far). Alongside the build;
		// it never rejects.
		// The route-map declaration that types `route(path, params)` rides
		// along with it: same source-tree derivation, same never-rejects
		// contract, same reason to skip it on an incremental pass.
		const declarations =
			config.incrementalFiles && config.incrementalFiles.length > 0
				? undefined
				: Promise.all([
						writeManifestKeysDeclaration(config, projectRoot),
						writeRouteMapDeclaration(config, projectRoot)
					]);
		const traceGlobal: typeof globalThis & {
			__absoluteBuildTracePhase?: BuildTracePhase;
		} = globalThis;
		const previousTracePhase = traceGlobal.__absoluteBuildTracePhase;
		const journal = createBuildJournal(projectRoot, isBuildTraceEnabled());
		try {
			const { fileGraph, ...result } = await buildUnlocked(config);
			await declarations;

			return attachFileGraph(result, fileGraph);
		} catch (error) {
			journal({ event: 'failure' });
			throw error;
		} finally {
			journal({ event: 'end', workers: currentBuildWorkerStats() });
			if (previousTracePhase)
				traceGlobal.__absoluteBuildTracePhase = previousTracePhase;
			else delete traceGlobal.__absoluteBuildTracePhase;
		}
	});
};
