import {
	dependencyMaps,
	type MapCollector,
	type MapOptions
} from '../dependencyMaps';
import {
	compilerRouteRegistry,
	registrySummary
} from '../compilerRouteRegistry';
import { fileGraphOf, type FileRouteGraph } from '../../build/fileRouteGraph';
import { captureElysiaRoutes } from '../elysiaAot';
import { orderAotManifest, prepareAotPages, startAotReuse } from '../aotReuse';
import { registerDebugStub } from '../debugStub';
import { compileIslands } from '../compileIslands';
import {
	computeVerifierPath,
	computeWorkerEntry,
	serverAotPlugin
} from '../serverAot';
import { buildAotPair } from '../compileAot';
import { COMPUTE_DIRECTORY, verifyComputeFiles } from '../../core/computeFiles';
import {
	isServerOnlyBuildFile,
	productionStaticIgnorePatterns
} from '../../core/serverOnlyStaticFiles';
import { computeTasks } from '../../build/computeTasks';
import {
	planEmbeddedFiles,
	prepareEmbeddedPayloads,
	withEmbeddedPayloadDirectory
} from '../../build/embeddedFilePlan';
import {
	createBuildJournal,
	withBuildMeasurement
} from '../../build/buildPerformance';
import { env } from 'bun';
import {
	COMPILE_TARGET_EXAMPLES,
	type CompileTarget,
	compileOutfileFor,
	crossCompileNativeWarning,
	isCrossCompile,
	parseCompileTarget
} from '../compileTarget';
import { withStaticLocales } from '../../utils/staticLocales';
import { prepareCompiledClientGraph } from '../../build/compiledClientGraph';
import { createExternalAssetPlugin } from '../../build/externalAssetPlugin';
import { maskLiterals } from '../../build/maskLiterals';
import { loadIslandRegistryBuildInfo } from '../../build/islandEntries';
import { resolveProductionServerDefine } from '../../build/resolveBuildMode';
import { staticRouteExpander } from '../../build/staticRouteExpansion';
import { withoutRevalidateToken } from '../../core/staticRuntimeOptions';
import { createIslandRegistryDefinitionPlugin } from '../../build/islandRegistryTransform';
import { createRoutePagesPlugin } from '../../build/routePagesPlugin';
import { isInsideDirectory } from '../../utils/isInsideDirectory';
import { createBunStringRawUnicodePlugin } from '../../build/bunStringRawUnicodePlugin';
import { finalizeAbsoluteMobileCompatibilityBuild } from '../../mobile/buildPipeline';
import { createAbsoluteMobileRouteMetadataPlugin } from '../../mobile/routeMetadataTransform';
import {
	ABSOLUTE_NATIVE_AUTH_CLIENTS_ENV,
	installAbsoluteMobileAuthEnvironment
} from '../../mobile/nativeAuth';
import { normalizeAbsoluteMobileConfig } from '../../mobile/config';
import { buildForgivingMissingExports } from '../../build/missingExports';
import { createAssetUrlPlugin } from '../../build/assetUrlPlugin';
import {
	cpSync,
	openSync,
	closeSync,
	existsSync,
	copyFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve
} from 'node:path';
import type { BuildConfig } from '../../../types/build';
import {
	DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS,
	DEFAULT_PORT,
	DEFAULT_WEBSOCKET_IDLE_TIMEOUT_SECONDS,
	MAX_HTTP_IDLE_TIMEOUT_SECONDS
} from '../../constants';
import {
	formatPrerenderFailure,
	formatPrerenderWarning,
	prerenderWithServer
} from '../../core/prerender';
import { getDurationString } from '../../utils/getDurationString';
import { stripStringsAndComments } from '../../utils/stripStringsAndComments';
import { withBuildDirectoryLock } from '../../utils/buildDirectoryLock';
import { loadConfig } from '../../utils/loadConfig';
import { formatTimestamp } from '../../utils/startupBanner';
import { sendTelemetryEvent } from '../telemetryEvent';
import { createElysiaOpenApiTypeboxPlugin } from '../elysiaOpenApiTypeboxPlugin';
import {
	createOptionalPeerPlugin,
	resolveServerBundleExternals
} from '../serverBundleExternals';
import { createNextPackagesPlugin } from '../../build/nextPackagesPlugin';
import { createReactShimAliasPlugin } from '../../build/reactShimAliasPlugin';
import { findFreePort, killStaleProcesses } from '../utils';
import { isRecord } from '../config/guards';

// ── Logging ─────────────────────────────────────────────────────
const cliTag = (color: string, message: string) =>
	`\x1b[2m${formatTimestamp()}\x1b[0m ${color}[cli]\x1b[0m ${color}${message}\x1b[0m`;

const compileBanner = (version: string) => {
	const resolvedVersion = version || 'unknown';
	console.log('');
	console.log(
		`  \x1b[36m\x1b[1mABSOLUTEJS\x1b[0m \x1b[2mv${resolvedVersion}\x1b[0m  \x1b[2mcompile\x1b[0m`
	);
	console.log('');
};

// ── File utilities ──────────────────────────────────────────────
const collectFiles = (dir: string) => {
	const result: string[] = [];
	let pending = readdirSync(dir, { withFileTypes: true });

	while (pending.length > 0) {
		const entry = pending.pop();
		if (!entry) continue;

		const fullPath = join(entry.parentPath, entry.name);
		if (entry.isDirectory())
			pending = pending.concat(
				readdirSync(fullPath, { withFileTypes: true })
			);
		else result.push(fullPath);
	}

	return result;
};

const INLINE_SOURCE_MAP_RE =
	/sourceMappingURL=data:application\/json(?:;[^,]+)?;base64,([A-Za-z0-9+/=]+)\s*$/;

export const rebaseInlineSourceMap = (filePath: string) => {
	const source = readFileSync(filePath, 'utf-8');
	const match = source.match(INLINE_SOURCE_MAP_RE);
	const encoded = match?.[1];
	if (!encoded) return;

	const map: unknown = JSON.parse(
		Buffer.from(encoded, 'base64').toString('utf-8')
	);
	if (!isRecord(map)) return;
	if (!Array.isArray(map.sources)) return;

	const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';
	const bundleDirectory = dirname(filePath);
	map.sources = map.sources.map((entry) => {
		if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(entry)) return entry;
		if (isAbsolute(entry)) return entry;
		if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(sourceRoot)) {
			return new URL(entry, sourceRoot).href;
		}

		return resolve(bundleDirectory, sourceRoot, entry);
	});
	delete map.sourceRoot;

	// Keep the original JSON semantics, but avoid allocating a full base64
	// string plus a second complete server bundle and its UTF-8 write buffer.
	const serialized = Buffer.from(JSON.stringify(map));
	const offset = (match.index ?? 0) + match[0].indexOf(',') + 1;
	const descriptor = openSync(filePath, 'w');
	const chunkBytes = 3 * 64 * 1024; // Multiple of three: no interior padding.
	try {
		writeFileSync(descriptor, source.slice(0, offset));
		for (let start = 0; start < serialized.length; start += chunkBytes)
			writeFileSync(
				descriptor,
				serialized
					.subarray(start, start + chunkBytes)
					.toString('base64')
			);
		writeFileSync(descriptor, source.slice(offset + encoded.length));
	} finally {
		closeSync(descriptor);
	}
};

const SERVER_RUNTIME_ASSET_RE =
	/new\s+URL\(\s*["'](\.\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
const SERVER_RUNTIME_IMPORT_META_DIR_JOIN_RE =
	/(?:join|resolve)\(\s*import\.meta\.dir\s*,\s*((?:(?:"[^"]+"|'[^']+')\s*,?\s*)+)\)/g;
const SERVER_RUNTIME_STRING_ARG_RE = /["']([^"']+)["']/g;
const SERVER_RUNTIME_SOURCE_EXTENSIONS = new Set([
	'.cjs',
	'.js',
	'.jsx',
	'.mjs',
	'.ts',
	'.tsx'
]);
const SERVER_RUNTIME_SCAN_SKIP_DIRS = new Set([
	'.absolutejs',
	'.git',
	'build',
	'dist',
	'node_modules'
]);

const hasSourceExtension = (filePath: string) =>
	SERVER_RUNTIME_SOURCE_EXTENSIONS.has(
		filePath.slice(filePath.lastIndexOf('.'))
	);

const normalizeServerRuntimeAssetPath = (parts: string[]) => {
	if (parts.length === 0) return null;
	if (
		parts.some(
			(part) => part === '..' || part.includes('/') || part.includes('\\')
		)
	)
		return null;

	return `./${parts.join('/')}`;
};

const collectProjectSourceFiles = (dir: string) => {
	const result: string[] = [];
	let pending = readdirSync(dir, { withFileTypes: true });

	while (pending.length > 0) {
		const entry = pending.pop();
		if (!entry) continue;

		const fullPath = join(entry.parentPath, entry.name);
		if (entry.isDirectory()) {
			if (SERVER_RUNTIME_SCAN_SKIP_DIRS.has(entry.name)) continue;
			pending = pending.concat(
				readdirSync(fullPath, { withFileTypes: true })
			);
		} else if (hasSourceExtension(fullPath)) {
			result.push(fullPath);
		}
	}

	return result;
};

const copyServerRuntimeAssetReferences = (outdir: string) => {
	const copied = new Set<string>();
	const normalizedOutdir = resolve(outdir);
	const copyReference = (filePath: string, relPath: string) => {
		const assetSource = resolve(dirname(filePath), relPath);
		if (!existsSync(assetSource) || !statSync(assetSource).isFile()) return;

		const assetTarget = resolve(
			normalizedOutdir,
			relPath.replace(/^\.\//, '')
		);
		if (!isInsideDirectory(normalizedOutdir, assetTarget)) return;
		if (copied.has(assetTarget)) return;
		copied.add(assetTarget);

		mkdirSync(dirname(assetTarget), { recursive: true });
		cpSync(assetSource, assetTarget, { force: true });
	};

	for (const filePath of collectProjectSourceFiles(process.cwd())) {
		const source = readFileSync(filePath, 'utf-8');
		SERVER_RUNTIME_ASSET_RE.lastIndex = 0;
		let match;
		while ((match = SERVER_RUNTIME_ASSET_RE.exec(source)) !== null) {
			const [, relPath] = match;
			if (!relPath) continue;

			copyReference(filePath, relPath);
		}

		SERVER_RUNTIME_IMPORT_META_DIR_JOIN_RE.lastIndex = 0;
		while (
			(match = SERVER_RUNTIME_IMPORT_META_DIR_JOIN_RE.exec(source)) !==
			null
		) {
			const [, args] = match;
			if (!args) continue;

			SERVER_RUNTIME_STRING_ARG_RE.lastIndex = 0;
			const parts: string[] = [];
			for (const partMatch of args.matchAll(
				SERVER_RUNTIME_STRING_ARG_RE
			)) {
				const [, part] = partMatch;
				if (part) parts.push(part);
			}
			const relPath = normalizeServerRuntimeAssetPath(parts);
			if (!relPath) continue;

			copyReference(filePath, relPath);
		}
	}
};

const readPackageVersion = (candidate: string) => {
	try {
		const pkg = JSON.parse(readFileSync(candidate, 'utf-8'));
		if (pkg.name !== '@absolutejs/absolute') return null;
		const ver: string = pkg.version;

		return ver;
	} catch {
		return null;
	}
};

const resolvePackageVersion = (candidates: string[]) => {
	for (const candidate of candidates) {
		const version = readPackageVersion(candidate);
		if (version) return version;
	}

	return '';
};

const tryImportBuild = async (candidate: string) => {
	try {
		const mod = await import(candidate);
		const buildFn: typeof import('../../core/build').build = mod.build;

		return buildFn;
	} catch {
		return null;
	}
};

const resolveBuildModule = async (candidates: string[]) => {
	const [candidate, ...remaining] = candidates;
	if (!candidate) {
		return undefined;
	}

	const mod = await tryImportBuild(candidate);
	if (mod) {
		return mod;
	}

	return resolveBuildModule(remaining);
};

const resolveJsxDevRuntimeCompatPath = () => {
	const candidates = [
		resolve(
			import.meta.dir,
			'..',
			'..',
			'dist',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(import.meta.dir, '..', '..', 'react', 'jsxDevRuntimeCompat.js'),
		resolve(import.meta.dir, '..', '..', 'react', 'jsxDevRuntimeCompat.ts'),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'dist',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'src',
			'react',
			'jsxDevRuntimeCompat.ts'
		)
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	return resolve(
		import.meta.dir,
		'..',
		'..',
		'react',
		'jsxDevRuntimeCompat.js'
	);
};

const jsxDevRuntimeCompatPath = resolveJsxDevRuntimeCompatPath();

export const shouldEmbedCompiledAsset = (
	relativePath: string,
	skip: Set<string> = new Set()
) => {
	if (skip.has(relativePath)) return false;
	// Stored pages and their sidecars belong to the production page handler.
	if (/^_prerendered[\\/]/.test(relativePath)) return false;
	if (relativePath.split(/[\\/]/).includes('.generated')) return false;
	if (relativePath.split(/[\\/]/).includes('node_modules')) return false;
	if (relativePath.replaceAll('\\', '/').includes('/server/')) return false;

	return true;
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const resolveCompileNativeAssets = (buildConfig: BuildConfig) =>
	(buildConfig.compile?.nativeAssets ?? []).filter((asset) => {
		if (!asset || typeof asset !== 'object') return false;
		if (typeof asset.import !== 'string' || asset.import.length === 0) {
			console.warn(
				cliTag(
					'\x1b[33m',
					'Ignoring compile.nativeAssets entry with missing import.'
				)
			);

			return false;
		}
		if (typeof asset.env !== 'string' || !ENV_NAME_RE.test(asset.env)) {
			console.warn(
				cliTag(
					'\x1b[33m',
					`Ignoring compile.nativeAssets entry for ${asset.import}: env must be a valid environment variable name.`
				)
			);

			return false;
		}

		return true;
	});

const requireForCompile = createRequire(import.meta.url);

const resolveNativeAssetForRuntime = (specifier: string) => {
	if (specifier.startsWith('.')) return resolve(process.cwd(), specifier);
	if (specifier.startsWith('/')) return specifier;

	return requireForCompile.resolve(specifier, { paths: [process.cwd()] });
};

const resolveCompileNativeAssetEnv = (buildConfig: BuildConfig) => {
	const nativeAssetEnv: Record<string, string> = {};
	for (const asset of resolveCompileNativeAssets(buildConfig)) {
		nativeAssetEnv[asset.env] = resolveNativeAssetForRuntime(asset.import);
	}

	return nativeAssetEnv;
};

const tryReadNodePackageJson = (packageDir: string) => {
	try {
		return JSON.parse(
			readFileSync(join(packageDir, 'package.json'), 'utf-8')
		);
	} catch {
		return null;
	}
};

const resolveProjectPackageDir = (specifier: string) =>
	resolve(process.cwd(), 'node_modules', ...specifier.split('/'));

// Skip type-checker output only in copied dependencies. Keep runtime
// TypeScript sources, source maps, native files and dynamically loaded assets.
export const isRuntimeDependencyFile = (path: string) =>
	!/(?:\.d\.[cm]?ts(?:\.map)?|\.tsbuildinfo)$/.test(path);

const copyPackageToBuild = (
	specifier: string,
	outdir: string,
	seen: Set<string>
) => {
	if (seen.has(specifier)) return;

	const srcDir = resolveProjectPackageDir(specifier);
	const pkg = tryReadNodePackageJson(srcDir);
	if (!pkg) return;
	seen.add(specifier);

	const destDir = join(outdir, 'node_modules', ...specifier.split('/'));
	rmSync(destDir, { force: true, recursive: true });
	cpSync(srcDir, destDir, {
		force: true,
		recursive: true,
		filter(source) {
			const rel = relative(srcDir, source);
			const [firstSegment] = rel.split(/[\\/]/);

			return (
				firstSegment !== 'node_modules' &&
				firstSegment !== '.git' &&
				(isRuntimeDependencyFile(rel) || !isFile(source))
			);
		}
	});

	const deps: Record<string, string> = {
		...(pkg.dependencies ?? {}),
		...(pkg.peerDependencies ?? {}),
		...(pkg.optionalDependencies ?? {})
	};
	for (const dep of Object.keys(deps)) {
		copyPackageToBuild(dep, outdir, seen);
	}
};

const copyAngularRuntimePackages = (
	buildConfig: BuildConfig,
	outdir: string
) => {
	if (!buildConfig.angularDirectory) return;

	const angularScopeDir = resolve(process.cwd(), 'node_modules', '@angular');
	const angularPackages = existsSync(angularScopeDir)
		? readdirSync(angularScopeDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.filter((entry) => entry.name !== 'compiler-cli')
				.map((entry) => `@angular/${entry.name}`)
		: [];

	const roots = new Set([...angularPackages, 'rxjs', 'tslib', 'typescript']);
	const seen = new Set<string>();
	for (const specifier of roots) {
		copyPackageToBuild(specifier, outdir, seen);
	}
};

const copyFrameworkRuntimePackages = (
	buildConfig: BuildConfig,
	outdir: string
) => {
	const seen = new Set<string>();

	if (buildConfig.svelteDirectory) {
		copyPackageToBuild('svelte', outdir, seen);
	}

	if (buildConfig.vueDirectory) {
		copyPackageToBuild('vue', outdir, seen);
		copyPackageToBuild('@vue/server-renderer', outdir, seen);
	}

	copyAngularRuntimePackages(buildConfig, outdir);

	// The framework roots above cover each framework's SSR core (some of which,
	// like @vue/server-renderer, are imported only by the bundled server and
	// never appear in a page chunk). But emitted page chunks ALSO import
	// transitive runtime deps the bundler left external — pulled in by app
	// libraries (e.g. @tanstack/vue-query → vue-demi, @vue/devtools-api) and so
	// unreachable from the roots' dependency graphs. Scan the chunks for the
	// bare specifiers they import and copy each referenced package (copyPackage-
	// ToBuild recurses its package.json deps). rewriteRuntimeModuleSpecifiers,
	// run next, then rewrites those imports onto the copied files; without the
	// copy it leaves them bare and they fail to resolve in the extracted runtime
	// ("Cannot find package 'X'").
	copyChunkReferencedPackages(outdir, seen);
};

const collectRuntimePackageSpecifiers = (distDir: string) => {
	const nodeModulesDir = join(distDir, 'node_modules');
	if (!existsSync(nodeModulesDir)) return [];

	const specifiers: string[] = [];
	for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		if (entry.name.startsWith('@')) {
			const scopeDir = join(nodeModulesDir, entry.name);
			for (const scopedEntry of readdirSync(scopeDir, {
				withFileTypes: true
			})) {
				if (scopedEntry.isDirectory()) {
					specifiers.push(`${entry.name}/${scopedEntry.name}`);
				}
			}
			continue;
		}

		specifiers.push(entry.name);
	}

	return specifiers.sort(
		(firstSpecifier, secondSpecifier) =>
			secondSpecifier.length - firstSpecifier.length
	);
};

const ensureRelativeModuleSpecifier = (fromFile: string, toFile: string) => {
	const rel = relative(dirname(fromFile), toFile).replace(/\\/g, '/');

	return rel.startsWith('.') ? rel : `./${rel}`;
};

const pickExportEntry = (value: unknown): string | undefined => {
	if (typeof value === 'string') return value;
	if (!isRecord(value)) return undefined;

	for (const key of ['bun', 'node', 'import', 'module', 'default']) {
		const entry = pickExportEntry(value[key]);
		if (entry) return entry;
	}

	return undefined;
};

const resolvePackageEntryFile = (
	distDir: string,
	packageSpecifiers: string[],
	specifier: string
) => {
	const packageSpecifier = packageSpecifiers.find(
		(root) => specifier === root || specifier.startsWith(`${root}/`)
	);
	if (!packageSpecifier) return null;

	const packageDir = join(
		distDir,
		'node_modules',
		...packageSpecifier.split('/')
	);
	const subpath = specifier.slice(packageSpecifier.length);
	const subPackageDir = subpath
		? join(packageDir, ...subpath.slice(1).split('/'))
		: null;
	const resolvedPackageDir =
		subPackageDir && existsSync(join(subPackageDir, 'package.json'))
			? subPackageDir
			: packageDir;
	const packageJsonPath = join(resolvedPackageDir, 'package.json');
	if (!existsSync(packageJsonPath)) return null;

	const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
	const exportKey =
		resolvedPackageDir !== subPackageDir && subpath ? `.${subpath}` : '.';
	const rootExport = pkg.exports?.[exportKey];
	const entry =
		pickExportEntry(rootExport) ??
		(resolvedPackageDir === subPackageDir || !subpath
			? (pkg.module ?? pkg.main ?? 'index.js')
			: `.${subpath}`);

	return join(resolvedPackageDir, entry);
};

const RUNTIME_JS_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const MODULE_SPECIFIER_RE =
	/(from\s*|import\s*|import\(\s*|require\(\s*)(["'])([^"']+)\2/g;

const isRuntimeJsFile = (filePath: string) =>
	RUNTIME_JS_EXTENSIONS.some((extension) => filePath.endsWith(extension));

const isNodeModulesPath = (filePath: string) =>
	filePath.split(/[\\/]/).includes('node_modules');

const isFile = (filePath: string) => {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
};

const resolveRuntimeJsFile = (candidate: string) => {
	if (!candidate) return null;

	const candidates = [
		candidate,
		...RUNTIME_JS_EXTENSIONS.map((extension) => `${candidate}${extension}`),
		...RUNTIME_JS_EXTENSIONS.map((extension) =>
			join(candidate, `index${extension}`)
		)
	];

	return (
		candidates.find(
			(filePath) => isRuntimeJsFile(filePath) && isFile(filePath)
		) ?? null
	);
};

const findContainingRuntimePackageDir = (filePath: string) => {
	let dir = dirname(filePath);

	while (dir !== dirname(dir)) {
		if (isNodeModulesPath(dir) && existsSync(join(dir, 'package.json'))) {
			return dir;
		}
		dir = dirname(dir);
	}

	return null;
};

const resolvePackageImportEntryFile = (fromFile: string, specifier: string) => {
	if (!specifier.startsWith('#')) return null;

	const packageDir = findContainingRuntimePackageDir(fromFile);
	if (!packageDir) return null;

	const pkg = tryReadNodePackageJson(packageDir);
	const entry = pickExportEntry(pkg?.imports?.[specifier]);
	if (!entry) return null;

	return join(packageDir, entry);
};

const collectRuntimeRewriteRoots = (distDir: string) =>
	collectFiles(distDir).filter(
		(filePath) => isRuntimeJsFile(filePath) && !isNodeModulesPath(filePath)
	);

/** Reduce a module specifier to its installable top-level package name
 *  (`@scope/name` or `name`), dropping any subpath. */
const toTopLevelPackage = (specifier: string) =>
	specifier
		.split('/')
		.slice(0, specifier.startsWith('@') ? 2 : 1)
		.join('/');

/** The framework's own package. Page chunks reference its subpath entries
 *  (e.g. `@absolutejs/absolute/svelte`), but it must NOT be copied into the
 *  compiled runtime's node_modules: the framework runtime is already provided
 *  by the embedded server bundle, so a node_modules copy is redundant weight in
 *  the binary, and its dependency graph reaches packages whose files cannot be
 *  raw-embedded (`Bun.file` rejects them), which would abort the whole
 *  embedded-runtime extraction. */
const FRAMEWORK_PACKAGE_NAME = '@absolutejs/absolute';

/** Copy every package that the emitted SSR page chunks import as a bare
 *  specifier into the compiled runtime's node_modules. The framework roots only
 *  reach packages declared in their own dependency graphs; app libraries are
 *  bundled into the chunks but can leave transitive deps external (e.g.
 *  vue-demi, @vue/devtools-api), and those must be present for the subsequent
 *  rewrite + runtime resolution to succeed.
 *
 *  Scope matters: only the page chunks need this. They are raw-embedded files
 *  extracted to /tmp and dynamically imported at SSR time, so their bare imports
 *  resolve solely against the runtime node_modules. The server bundle (and the
 *  generated entrypoint) live at the dist root and ARE part of the
 *  `bun build --compile` graph, so their bare externals (elysia, typescript,
 *  …) resolve from the binary itself and must NOT be copied — copying the
 *  server's full external tree both bloats the binary and pulls packages whose
 *  files can't be embedded (breaking the whole runtime extraction). Skipping
 *  root-level files excludes the server bundle while keeping every framework
 *  page chunk (which always lives in a subdirectory). No-op for builtins and
 *  uninstalled packages (copyPackageToBuild skips them). */
const copyChunkReferencedPackages = (distDir: string, seen: Set<string>) => {
	const distRoot = resolve(distDir);
	for (const filePath of collectRuntimeRewriteRoots(distDir)) {
		if (resolve(dirname(filePath)) === distRoot) continue;
		const source = readFileSync(filePath, 'utf-8');
		for (const match of source.matchAll(MODULE_SPECIFIER_RE)) {
			const [, , , specifier] = match;
			if (
				!specifier ||
				isBuiltin(specifier) ||
				specifier.startsWith('.') ||
				specifier.startsWith('/') ||
				specifier.startsWith('#') ||
				specifier.startsWith('node:') ||
				specifier.startsWith('bun:')
			) {
				continue;
			}
			const packageName = toTopLevelPackage(specifier);
			if (packageName === FRAMEWORK_PACKAGE_NAME) continue;
			copyPackageToBuild(packageName, distDir, seen);
		}
	}
};

export const rewriteRuntimeModuleSpecifiers = (distDir: string) => {
	const packageSpecifiers = collectRuntimePackageSpecifiers(distDir);
	if (packageSpecifiers.length === 0) return;

	const pending = collectRuntimeRewriteRoots(distDir);
	const seen = new Set<string>();
	const enqueue = (filePath: string | null) => {
		if (!filePath || seen.has(filePath) || !isRuntimeJsFile(filePath))
			return;
		if (!isFile(filePath)) return;
		pending.push(filePath);
	};

	for (let index = 0; index < pending.length; index += 1) {
		const filePath = pending[index];
		if (!filePath || seen.has(filePath)) continue;
		seen.add(filePath);

		const source = readFileSync(filePath, 'utf-8');
		// Only rewrite REAL imports. Mask template-literal code samples and
		// comment bodies first so a `from '...'` inside rendered example code
		// isn't rewritten — that would diverge from the SSR pre-render output and
		// trip a React hydration mismatch on the code block.
		const { masked, restore } = maskLiterals(source);
		const rewrittenMasked = masked.replace(
			MODULE_SPECIFIER_RE,
			(match, prefix, quote, specifier) => {
				// A transitive browser shim can share a name with a built-in.
				// Preserve native resolution even if that shim was copied.
				if (isBuiltin(specifier)) return match;

				if (
					typeof specifier === 'string' &&
					specifier.startsWith('.')
				) {
					enqueue(
						resolveRuntimeJsFile(
							resolve(dirname(filePath), specifier)
						)
					);

					return match;
				}

				const packageImportTarget = resolveRuntimeJsFile(
					resolvePackageImportEntryFile(filePath, specifier) ?? ''
				);
				if (packageImportTarget) {
					enqueue(packageImportTarget);

					return `${prefix}${quote}${ensureRelativeModuleSpecifier(filePath, packageImportTarget)}${quote}`;
				}

				const target = resolveRuntimeJsFile(
					resolvePackageEntryFile(
						distDir,
						packageSpecifiers,
						specifier
					) ?? ''
				);
				if (!target) return match;
				enqueue(target);

				return `${prefix}${quote}${ensureRelativeModuleSpecifier(filePath, target)}${quote}`;
			}
		);
		const rewritten = restore(rewrittenMasked);

		if (rewritten !== source) {
			writeFileSync(filePath, rewritten);
		}
	}
};

// ── Generate the compile entrypoint ─────────────────────────────
const generateEntrypoint = async (
	distDir: string,
	serverEntry: string,
	prerenderMap: Map<string, string>, // route -> prerendered file path
	version: string,
	buildConfig: BuildConfig,
	computeFiles: Record<string, string>,
	payloadDirectory: string,
	aot: boolean,
	serverChunks: string[],
	privateMaps?: MapCollector
) => {
	verifyComputeFiles(distDir, computeFiles);
	const allFiles = collectFiles(distDir);
	const serverBundleName = `${basename(serverEntry).replace(/\.[^.]+$/, '')}.js`;
	const embeddedSkip = new Set(['_compile_entrypoint.ts', ...serverChunks]);
	if (aot) embeddedSkip.add(serverBundleName);
	const assetSkip = new Set([
		serverBundleName,
		'manifest.json',
		'_compile_entrypoint.ts'
	]);

	const embeddedFiles = allFiles.filter((file) => {
		// Compared against `/`-separated names on every platform.
		const rel = relative(distDir, file).replaceAll('\\', '/');
		if (embeddedSkip.has(rel) || privateMaps?.collect(rel, file))
			return false;
		if (rel.startsWith(`${COMPUTE_DIRECTORY}/`))
			return Object.hasOwn(
				computeFiles,
				rel.slice(COMPUTE_DIRECTORY.length + 1)
			);

		return true;
	});

	const serverOnly = isServerOnlyBuildFile(
		productionStaticIgnorePatterns(distDir, join(distDir, serverBundleName))
	);
	const clientFiles = embeddedFiles.filter((file) => {
		const path = relative(distDir, file).replaceAll('\\', '/');

		return (
			shouldEmbedCompiledAsset(path, assetSkip) &&
			!prerenderMap.has(`/${path}`) &&
			!serverOnly(`/${path}`)
		);
	});

	const imports: string[] = [];
	const nativeImports: string[] = [];
	const nativeMappings: string[] = [];
	const embeddedMappings: string[] = [];

	const mappings: string[] = [];
	/* The paths the build hashed, read from the manifest and inlined: the
	 * compiled server decides its cache policy from this rather than from
	 * what a file name looks like. Same rule as
	 * `src/core/precompressed.ts`, which is the source of truth; the table
	 * in `tests/unit/core/assetCachePolicy.test.ts` holds the two copies to
	 * the same answers. */
	const manifestPath = join(distDir, 'manifest.json');
	const readHashedAssetPaths = () => {
		if (!existsSync(manifestPath)) return [];
		const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
		if (typeof parsed !== 'object' || parsed === null) return [];

		return Object.values(parsed).filter(
			(value): value is string => typeof value === 'string'
		);
	};
	const hashedAssetPaths = readHashedAssetPaths();
	// The manifest records absolute paths for SSR modules and web paths
	// for client assets. Only immutable, emitted server JS inside this build
	// can enter the AOT registry. Keep module evaluation lazy.
	const emitted = aot ? new Set(allFiles) : undefined;
	const pages = aot
		? [
				...new Set(
					[
						...hashedAssetPaths,
						...allFiles.filter((file) => {
							const rel = relative(distDir, file).replaceAll(
								'\\',
								'/'
							);

							return (
								rel.startsWith('conventions/') ||
								/^angular\/vendor\/server\/angular_[^/]+\.js$/.test(
									rel
								)
							);
						})
					]
						.filter(
							(file) =>
								isAbsolute(file) &&
								file.endsWith('.js') &&
								isInsideDirectory(distDir, file) &&
								emitted?.has(file)
						)
						.map((file) =>
							relative(distDir, file).replaceAll('\\', '/')
						)
				)
			].sort()
		: [];
	// Angular normally resolves its event replay helper from node_modules.
	// Preserve it in standalone builds without shipping the compiler package.
	const angularReplay = () => {
		if (!buildConfig.angularDirectory) return '';
		try {
			const path = Bun.resolveSync(
				'@angular/core/event-dispatch-contract.min.js',
				process.cwd()
			);

			return `Reflect.set(globalThis, Symbol.for("absolutejs.aot.angularEventReplay"), ${JSON.stringify(readFileSync(path, 'utf8'))});`;
		} catch {
			// Older Angular installs may omit the contract. The runtime warns once.
			return '';
		}
	};
	const pageRegistry = aot
		? `const pageModules = new Map<string,()=>Promise<unknown>>([
 ${pages.map((file) => `[join(runtimeDir,${JSON.stringify(file)}),()=>import(${JSON.stringify(`./${file}`)})]`).join(',\n')}
 ]);
 Reflect.set(globalThis, Symbol.for("absolutejs.aot.pages"), pageModules);
 ${angularReplay()}`
		: '';
	const embeddedVarMap = new Map<string, string>();
	const nativeAssets = resolveCompileNativeAssets(buildConfig);

	nativeAssets.forEach((asset, idx) => {
		const varName = `__native${idx}`;
		const importSpecifier = asset.import.startsWith('.')
			? resolve(process.cwd(), asset.import)
			: asset.import;
		nativeImports.push(
			`import ${varName} from ${JSON.stringify(importSpecifier)} with { type: "file" };`
		);
		nativeMappings.push(
			`\t[${JSON.stringify(asset.env)}, resolveNativeAssetPath(${varName})],`
		);
	});

	const embeddedPlan = planEmbeddedFiles(distDir, embeddedFiles);
	const prepared = await prepareEmbeddedPayloads(
		embeddedPlan,
		clientFiles,
		payloadDirectory,
		!aot
	);
	createBuildJournal(
		process.cwd(),
		/^(1|true|yes)$/i.test(env.ABSOLUTE_BUILD_TRACE ?? '')
	)({
		event: 'compile-embedded-files',
		...prepared.summary,
		...embeddedPlan.summary
	});
	prepared.blocks.forEach((block, index) => {
		const name = `__dependencies${index}`;
		imports.push(
			`import ${name} from ${JSON.stringify(block.path)} with { type: "file" };`
		);
		embeddedMappings.push(
			`\t[${JSON.stringify(block.members)}, ${name}, ${block.originalBytes}],`
		);
	});
	const importedPayloads = new Set<number>();
	for (const entry of embeddedPlan.entries) {
		if (prepared.packed.has(entry.index)) continue;
		const rel = entry.relativePath;
		const payload = prepared.payloads.get(entry.index);
		if (!payload) throw new Error('Missing embedded payload');
		const varName = `__a${entry.index}`;
		embeddedVarMap.set(rel, varName);
		if (!importedPayloads.has(entry.index)) {
			// Bun AOT loads a path once. Give opaque payloads their own names
			// so SSR/worker modules keep their code loader and HTML/JSON files
			// cannot be inferred as typed modules in the generated asset table.
			let embeddedPath = payload.path;
			if (aot) {
				embeddedPath = join(
					payloadDirectory,
					`asset-${entry.index}.bin`
				);
				copyFileSync(payload.path, embeddedPath);
			}
			imports.push(
				`import ${varName} from ${JSON.stringify(embeddedPath)} with { type: "file" };`
			);
			importedPayloads.add(entry.index);
		}
		embeddedMappings.push(
			`\t[${JSON.stringify(rel)}, ${varName}, ${payload.originalBytes}],`
		);
	}

	clientFiles.forEach((filePath) => {
		const rel = relative(distDir, filePath).replace(/\\/g, '/');
		const varName = embeddedVarMap.get(rel);
		if (!varName) return;
		const urlPath = `/${rel}`;

		mappings.push(`\t"${urlPath}": ${varName},`);

		// Add unhashed alias for worker files
		const workerParts =
			rel.startsWith('workers/') && rel.endsWith('.js')
				? rel.match(/^(workers\/[^.]+\.worker)\.[a-z0-9]+\.js$/)
				: null;
		if (workerParts && !prerenderMap.has(`/${workerParts[1]}.js`)) {
			mappings.push(`\t"/${workerParts[1]}.js": ${varName},`);
		}
	});

	const runtimeBuildId = `${version}-${Date.now().toString(36)}`;
	// The revalidation token is not embedded in the binary; the server
	// takes it from its environment (staticRuntimeOptions.ts).
	const runtimeConfigSource = JSON.stringify(
		{
			...buildConfig,
			...(buildConfig.static
				? { static: withoutRevalidateToken(buildConfig.static) }
				: {})
		},
		(_key, value) =>
			typeof value === 'function' || typeof value === 'symbol'
				? undefined
				: value,
		2
	);

	// The literal import lets Bun discover the server at build time, while
	// keeping evaluation after the runtime environment and assets are ready.
	const serverLoader = aot
		? `import(${JSON.stringify(`./${serverBundleName}`)})`
		: `import(pathToFileURL(join(runtimeDir, ${JSON.stringify(serverBundleName)})).href)`;

	// Keep the AOT entrypoint unchanged. Only JIT extracts package blocks.
	const unpackDependencies = prepared.blocks.length
		? `if (Array.isArray(rel)) {
				const file = typeof source === "string" ? Bun.file(source) : source;
				const bytes = gunzipSync(await file.arrayBuffer(), { maxOutputLength: originalBytes });
				if (bytes.length !== originalBytes) throw new Error("Dependency block size mismatch");
				let start = 0;
				for (const [name, size] of rel) {
					const end = start + size;
					await Bun.write(join(runtimeDir, name), bytes.subarray(start, end), { createPath: true });
					start = end;
				}
				continue;
			}
			`
		: '';

	return `// Auto-generated compile entrypoint
// ── Native asset imports ────────────────────────────────────────
${nativeImports.join('\n')}

// ── Embedded asset imports ──────────────────────────────────────
${imports.join('\n')}

import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
// Elysia's WebSocket dispatcher (stateless: routes every event through
// ws.data.*). Wiring it into Bun.serve below is what lets compiled servers
// serve .ws() routes — without it every upgrade falls through to a 404.
import { buildGlobalWSHandler } from "elysia/ws";
import { createClientAssetArchive } from ${JSON.stringify([resolve(import.meta.dir, '../../runtime/clientAssetArchive.ts'), resolve(import.meta.dir, '../runtime/clientAssetArchive.js')].find((path) => existsSync(path)))};

import { installGracefulShutdown } from ${JSON.stringify([resolve(import.meta.dir, '../../core/gracefulShutdown.ts'), resolve(import.meta.dir, '../core/gracefulShutdown.js')].find((path) => existsSync(path)))};
import { loadProductionTls } from ${JSON.stringify([resolve(import.meta.dir, '../../runtime/productionTls.ts'), resolve(import.meta.dir, '../runtime/productionTls.js')].find((path) => existsSync(path)))};

const SERVER_MODULE = (runtimeDir: string) => ${serverLoader};
const RUNTIME_BUILD_ID = ${JSON.stringify(runtimeBuildId)};
const RUNTIME_CONFIG_SOURCE = ${JSON.stringify(runtimeConfigSource)};
const ORIGINAL_BUILD_DIR = ${JSON.stringify(resolve(distDir))};
const ORIGINAL_BUILD_DIR_NORMALIZED = ORIGINAL_BUILD_DIR.replace(/\\\\/g, "/");
const EMBEDDED_NATIVE_AUTH_CLIENTS = ${JSON.stringify(process.env[ABSOLUTE_NATIVE_AUTH_CLIENTS_ENV])};

const resolveNativeAssetPath = (assetPath: string) => {
	try {
		return fileURLToPath(new URL(assetPath, import.meta.url));
	} catch {
		return assetPath;
	}
};

const NATIVE_ASSETS: Array<[string, string]> = [
${nativeMappings.join('\n')}
];

// ── Asset URL → embedded path map ───────────────────────────────
const ASSETS: Record<string, string> = {
${mappings.join('\n')}
};

// ── Embedded build files → source paths ─────────────────────────
const EMBEDDED_FILES: Array<[string${prepared.blocks.length ? ' | Array<[string, number]>' : ''}, string | Blob, number]> = [
${embeddedMappings.join('\n')}
];

// ── MIME types ──────────────────────────────────────────────────
const MIME: Record<string, string> = {
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".json": "application/json",
	".xml": "application/xml",
	".txt": "text/plain; charset=utf-8",
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".webp": "image/webp",
	".avif": "image/avif",
};

const getMime = (p: string) =>
	MIME[p.substring(p.lastIndexOf("."))] ?? "application/octet-stream";

// A path the build hashed may be cached forever, because its URL changes
// with its content. Everything else revalidates, including a file whose
// name merely looks hashed: guessing from the name pinned icon-512x512.png
// for a year. Mirrors src/core/precompressed.ts.
const HASHED_ASSETS = new Set<string>([
${hashedAssetPaths.map((path) => `	${JSON.stringify(path)},`).join('\n')}
]);
const isFingerprintedAsset = (p: string) => {
	if (p.startsWith("/.absolutejs/")) return true;
	const base = p.slice(p.lastIndexOf("/") + 1);
	if (/^chunk-[0-9a-z]{8,}\\.js$/i.test(base)) return true;
	if (/\\.[0-9a-f]{8}\\.[0-9a-z]+$/i.test(base)) return true;
	return HASHED_ASSETS.has(p);
};

// ── Server ──────────────────────────────────────────────────────
const launchDirectory = process.cwd();
const port = Number(process.env.PORT) || ${DEFAULT_PORT};

// HTTP idleTimeout (seconds). Bun's 10s default reaps long-lived/streaming
// responses (SSE, AI turns, long polls) with no error. Default high and honor
// ABSOLUTE_IDLE_TIMEOUT at runtime; 0 disables; clamp to Bun's [1, 255] range.
const resolveIdleTimeout = () => {
	const raw = process.env.ABSOLUTE_IDLE_TIMEOUT;
	if (raw === undefined || raw.trim() === "") return ${DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS};
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return ${DEFAULT_HTTP_IDLE_TIMEOUT_SECONDS};
	if (parsed === 0) return 0;
	return Math.min(Math.max(Math.round(parsed), 1), ${MAX_HTTP_IDLE_TIMEOUT_SECONDS});
};
const idleTimeout = resolveIdleTimeout();

// Uncaught-error safety net for the compiled binary. \`bun --hot\` and
// \`bun dev\` both keep the process alive on uncaught throws / rejections;
// a standalone executable has no such wrapper, so a stream-error inside
// a route handler (\`controller.error(new Error(...))\`) would otherwise
// kill the server. Log loudly + stay up — same shape as the resilience
// every production HTTP server is expected to have.
process.on("uncaughtException", (err) => {
	console.error("[absolutejs] uncaught exception:", err);
});
process.on("unhandledRejection", (reason) => {
	console.error("[absolutejs] unhandled rejection:", reason);
});

let stopRuntime: (() => Promise<void>) | undefined;
let runtimeFetchPromise: Promise<((request: Request) => Response | Promise<Response>) | null> | undefined;

const getRuntimeDir = () => {
	const hash = createHash("sha1")
		.update(import.meta.path)
		.update(RUNTIME_BUILD_ID)
		.digest("hex")
		.slice(0, 12);

	return join(tmpdir(), "absolutejs-compiled-runtime-" + hash);
};

const COMPUTE_FILES: Record<string,string> = ${JSON.stringify(computeFiles)};
import { verifyComputeFiles } from ${JSON.stringify(computeVerifierPath())};
// Never expose a partially written tree to another process. Each cold
// launch prepares a private sibling, then atomically publishes one winner.
const materializeRuntimeFiles = async () => {
	const runtimeDir = getRuntimeDir();
	const configName = "absolute.config.${aot ? 'json' : 'mjs'}";
	const configPath = join(runtimeDir, configName);
	const ready = () => existsSync(join(runtimeDir, ".ready")) && existsSync(configPath);

	if (!ready()) {
		const staging = await mkdtemp(runtimeDir + ".tmp-");
		let published = false;
		try {
			await extractRuntime(staging, runtimeDir, configName);
			try {
				await rename(staging, runtimeDir);
				published = true;
			} catch (error) {
				// Windows and POSIX report different errors for an existing directory.
				if (!ready()) throw error;
			}
		} finally {
			if (!published) await rm(staging, { recursive: true, force: true });
		}
		if (published) return { configPath, runtimeDir };
	}
	verifyComputeFiles(runtimeDir, COMPUTE_FILES);
	return { configPath, runtimeDir };
};

const extractRuntime = async (runtimeDir: string, destination: string, configName: string) => {
	let nextFile = 0;
	const directories = new Map<string, Promise<string | undefined>>();
	const extractFiles = async () => {
		while (nextFile < EMBEDDED_FILES.length) {
			const entry = EMBEDDED_FILES[nextFile++];
			if (!entry) continue;
			const [rel, source, originalBytes] = entry;
			${unpackDependencies}const target = join(runtimeDir, rel);
			const folder = dirname(target);
			let pending = directories.get(folder);
			if (!pending) {
				pending = mkdir(folder, { recursive: true });
				directories.set(folder, pending);
			}
			await pending;
			const input = typeof source === "string" ? Bun.file(source) : source;
			if (!originalBytes) {
				await Bun.write(target, input);
				continue;
			}
			const decoded = gunzipSync(await input.arrayBuffer(), { maxOutputLength: originalBytes });
			if (decoded.length !== originalBytes) throw new Error("Embedded payload size mismatch");
			await Bun.write(target, decoded);
		}
	};
	// Finish every writer before failure cleanup removes the staging tree.
	const results = await Promise.allSettled(Array.from({ length: 4 }, extractFiles));
	for (const result of results) if (result.status === "rejected") throw result.reason;

	writeFileSync(
		join(runtimeDir, configName),
		${aot ? 'RUNTIME_CONFIG_SOURCE' : '"export default " + RUNTIME_CONFIG_SOURCE + ";\\n"'}
	);
	rewriteRuntimeJsonPaths(runtimeDir, destination, "manifest.json");
	rewriteRuntimeJsonPaths(runtimeDir, destination, "conventions.json");
	verifyComputeFiles(runtimeDir, COMPUTE_FILES);
	writeFileSync(join(runtimeDir, ".ready"), String(Date.now()));
};

const rewriteRuntimePath = (value: string, runtimeDir: string) => {
	const normalized = value.replace(/\\\\/g, "/");
	if (normalized === ORIGINAL_BUILD_DIR_NORMALIZED) return runtimeDir;
	if (!normalized.startsWith(ORIGINAL_BUILD_DIR_NORMALIZED + "/")) return value;

	const rel = normalized.slice(ORIGINAL_BUILD_DIR_NORMALIZED.length + 1);
	return join(runtimeDir, ...rel.split("/"));
};

const rewriteRuntimeJsonValue = (value: unknown, runtimeDir: string): unknown => {
	if (typeof value === "string") return rewriteRuntimePath(value, runtimeDir);
	if (Array.isArray(value))
		return value.map((item) => rewriteRuntimeJsonValue(item, runtimeDir));
	if (!value || typeof value !== "object") return value;

	const next: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		next[key] = rewriteRuntimeJsonValue(child, runtimeDir);
	}

	return next;
};

const rewriteRuntimeJsonPaths = (runtimeDir: string, destination: string, fileName: string) => {
	const filePath = join(runtimeDir, fileName);
	if (!existsSync(filePath)) return;

	const original = JSON.parse(readFileSync(filePath, "utf-8"));
	const rewritten = rewriteRuntimeJsonValue(original, destination);
	writeFileSync(filePath, JSON.stringify(rewritten, null, "\\t"));
};

const resolveRuntimeFetch = async () => {
	const { configPath, runtimeDir } = await materializeRuntimeFiles();
	for (const [envName, assetPath] of NATIVE_ASSETS) {
		process.env[envName] = assetPath;
	}
	process.env.ABSOLUTE_BUILD_DIR = runtimeDir;
	if (EMBEDDED_NATIVE_AUTH_CLIENTS)
		process.env.ABSOLUTE_AUTH_NATIVE_CLIENTS = EMBEDDED_NATIVE_AUTH_CLIENTS;
	process.env.ABSOLUTE_CONFIG = configPath;
	process.env.ABSOLUTE_COMPILED_RUNTIME = "1";
	process.env.ABSOLUTE_ELYSIA_AOT = "${aot && buildConfig.compile?.elysiaAot === true ? '1' : '0'}";
	process.env.ABSOLUTE_VERSION = process.env.ABSOLUTE_VERSION || "${version}";
	process.env.NODE_ENV = "production";
	process.env.ABSOLUTE_LAUNCH_DIR = launchDirectory;
	process.chdir(runtimeDir);

	${pageRegistry}
 const mod = await SERVER_MODULE(runtimeDir);
	const runtimeServer = mod.server ?? mod.default${aot ? '' : ' ?? mod.app'};
	const fetchHandler = runtimeServer?.fetch;
	if (typeof fetchHandler !== "function") return null;

	// Elysia .ws() handlers upgrade via \`context.server ?? app.server\`. The
	// compiled runtime never calls app.listen() (the networking plugin returns
	// early when ABSOLUTE_COMPILED_RUNTIME=1), so app.server stays null. Point it
	// at the live Bun server below so WebSocket upgrades resolve instead of 404ing.
	if (runtimeServer && typeof runtimeServer === "object") {
		runtimeServer.server = server;
		// Compiled listeners skip app.listen() and its onStart hooks. Give the
		// error fallback the same live app so it defers to application handlers.
		globalThis.__absoluteLiveApp = runtimeServer;
		if (typeof runtimeServer.stop === "function")
			stopRuntime = async () => {await runtimeServer.stop(false);};
	}

	return fetchHandler.bind(runtimeServer);
};

const getRuntimeFetch = () => {
	runtimeFetchPromise ??= resolveRuntimeFetch().catch((error) => {
		console.error("[compile] Failed to load embedded runtime:", error);

		// Module evaluation failures can be cached by the loader. Keep the app
		// unready until restart and never cache a failure as a missing route.
		return () => new Response("Service unavailable", {
			status: 503,
			headers: { "cache-control": "no-store" }
		});
	});

	return runtimeFetchPromise;
};

let archivedAsset: ((path: string) => Promise<Blob | undefined>) | undefined;
try {
	archivedAsset = await createClientAssetArchive(ASSETS);
} catch (error) {
	console.error("[compile] Client asset retention unavailable:", error);
}

// HTTPS from the binary itself: the \`tls\` config it was built with, or
// ABSOLUTE_TLS_CERT / ABSOLUTE_TLS_KEY at run time. Read here, before the
// runtime changes directory, so a relative path means what it did where
// the binary was started. A certificate that cannot be used throws, and
// the binary exits instead of serving plain HTTP.
const loadTlsOrExit = () => {
	try {
		return loadProductionTls(JSON.parse(RUNTIME_CONFIG_SOURCE).tls);
	} catch (error) {
		// Said and exited non-zero by hand: the safety net above keeps the
		// process alive through an uncaught error, and a supervisor has to
		// see this one as a failed start.
		console.error("[absolutejs] " + (error instanceof Error ? error.message : String(error)));
		process.exit(1);
	}
};
const productionTls = loadTlsOrExit();
if (productionTls?.warning) console.warn("[absolutejs] " + productionTls.warning);

// Reject altered native deployments before opening the listener. Keep the
// verification immediately before dynamic import too, even after static traffic.
if (Object.keys(COMPUTE_FILES).some(name => name.endsWith("/task.mjs")))
    await materializeRuntimeFiles().catch(error => {
        console.error("[absolutejs] Native Compute startup failed:", error);
        process.exit(1);
    });

const server = Bun.serve({
	port,
	idleTimeout,
	...(productionTls?.serve ?? {}),
	// Registering Elysia's WebSocket dispatcher here (plus assigning app.server in
	// resolveRuntimeFetch) is what makes .ws() routes work in a compiled server —
	// without it, every upgrade request falls through to the 404 below.
	//
	// idleTimeout + sendPings keep long-lived sockets (voice intake, referee,
	// realtime sync) alive through greeting playback / silent listening. The
	// compiled runtime builds its own Bun.serve and never reads the app's
	// WebSocket capability config, so without these a quiet caller was killed at Bun's small
	// fallback (~60s) with INACTIVE_CLIENT. sendPings (Bun default, explicit here)
	// is protocol-level keepalive the browser answers without JS — so a throttled
	// background tab still responds. The low-level Elysia 2 dispatcher is public
	// and carries no Bun keepalive options, so these remain Absolute-owned.
	websocket: {
		idleTimeout: ${DEFAULT_WEBSOCKET_IDLE_TIMEOUT_SECONDS},
		sendPings: true,
		...buildGlobalWSHandler()${aot ? ' as Bun.WebSocketHandler<import("elysia/ws").WSConnectionData>' : ''}
	},
	async fetch(request) {
		const url = new URL(request.url);

		// Check for embedded asset
		let assetPath: string;
		try { assetPath = decodeURIComponent(url.pathname); }
		catch { return new Response("Malformed asset path", { status: 400 }); }
		// Only static assets bypass the application. Its production hook
		// owns all page responses, including guards, data requests and ISR.
		const readAsset = request.method === "GET" || request.method === "HEAD";
		const embedded = readAsset
			? ASSETS[url.pathname] ?? ASSETS[assetPath]
			: undefined;
		if (embedded) {
			return new Response(Bun.file(embedded), {
				headers: {
					"cache-control": url.pathname.startsWith("/_absolute/assets/") || isFingerprintedAsset(url.pathname)
						? "public, max-age=31536000, immutable"
						: "public, max-age=0, must-revalidate",
					"content-type": getMime(url.pathname),
				},
			});
		}

		if (readAsset && url.pathname.startsWith("/_absolute/assets/")) {
			const retained = await archivedAsset?.(url.pathname) ?? await archivedAsset?.(assetPath);
			if (retained) return new Response(retained, { headers: {
				"content-type": getMime(url.pathname),
				"cache-control": "public, max-age=31536000, immutable",
				"x-content-type-options": "nosniff"
			} });
			return new Response("Asset release no longer available. Refresh to load the current release.", { status: 404, headers: { "cache-control": "no-store" } });
		}
		const runtimeFetch = await getRuntimeFetch();
		if (runtimeFetch) return runtimeFetch(request);

		return new Response("Not found", { status: 404 });
	},
});

// The compiled listener bypasses app.listen(), so onStart never installs
// the normal drain. Keep the listener handle even after app.stop clears it.
const shutdown = JSON.parse(RUNTIME_CONFIG_SOURCE).shutdown;
if (shutdown !== false) installGracefulShutdown({
	readinessGraceMs: shutdown?.readinessGraceMs,
	drainTimeoutMs: shutdown?.drainTimeoutMs,
	cleanupTimeoutMs: shutdown?.cleanupTimeoutMs,
	app: () => ({
		async stop(force?: boolean) {
			if (force) return server.stop(true);
			const drained = server.stop(false);
			await drained;
			if (stopRuntime) await stopRuntime();
		}
	})
});

// Register in the global instance registry so 'absolute ps' can see this
// compiled binary. Best-effort; never blocks startup. Dead entries are pruned
// on read, so a hard kill that skips the exit handler is harmless.
try {
	const absInstancesDir = join(homedir(), ".absolutejs", "instances");
	mkdirSync(absInstancesDir, { recursive: true });
	const absInstanceFile = join(absInstancesDir, process.pid + ".json");
	writeFileSync(
		absInstanceFile,
		JSON.stringify(
			{
				// Bun sets process.argv[0] to "bun" in a compiled binary;
				// process.execPath is the real standalone executable path.
				command: process.execPath ? [process.execPath] : [],
				configPath: null,
				controllerPid: process.pid,
				cwd: process.cwd(),
				frameworks: [],
				host: "localhost",
				https: false,
				logFile: null,
				name: basename(process.execPath || "compiled"),
				pid: process.pid,
				port: server.port,
				ppid: process.ppid,
				source: "compiled",
				startedAt: new Date().toISOString()
			},
			null,
			2
		)
	);
	process.on("exit", () => {
		try {
			unlinkSync(absInstanceFile);
		} catch {
			/* already gone */
		}
	});
} catch {
	/* registry is best-effort */
}

const assetCount = Object.keys(ASSETS).length;
const pageCount = ${prerenderMap.size};
console.log(\`
  \\x1b[36m\\x1b[1mABSOLUTEJS\\x1b[0m \\x1b[2mv${version}\\x1b[0m  \\x1b[2mcompiled executable\\x1b[0m

  \\x1b[32m➜\\x1b[0m  \\x1b[1mLocal:\\x1b[0m   \${productionTls ? "https" : "http"}://localhost:\${server.port}/

  \\x1b[2m\${pageCount} pre-rendered pages, \${assetCount} embedded assets, runtime fallback\\x1b[0m
\`);
`;
};

type StubPluginOptions = {
	aot?: boolean;
	stubAngular?: boolean;
	stubReact?: boolean;
	stubSvelte?: boolean;
	stubVue?: boolean;
};

// ── Stub plugin (shared with start.ts) ──────────────────────────
const createStubPlugin = (
	options: StubPluginOptions = {}
): import('bun').BunPlugin => ({
	name: 'stub-framework-sources',
	setup(bld) {
		const escapeRegex = (value: string) =>
			value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const runtimeStubs = new Map<string, string>();
		if (options.stubReact) {
			runtimeStubs.set(
				'react',
				'export const createElement = () => null; export default { createElement };'
			);
			runtimeStubs.set(
				'react-dom/server',
				'const unavailable = async () => { throw new Error("React runtime is unavailable in this compiled app."); }; export const renderToReadableStream = unavailable; export const renderToString = unavailable; export const renderToStaticMarkup = unavailable;'
			);
			runtimeStubs.set(
				'react-dom',
				'export const createPortal = () => null; export default { createPortal };'
			);
			runtimeStubs.set(
				'react/jsx-runtime',
				'export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol.for("react.fragment");'
			);
			runtimeStubs.set(
				'react/jsx-dev-runtime',
				'export const jsxDEV = () => null; export const Fragment = Symbol.for("react.fragment");'
			);
		}
		if (options.stubSvelte) {
			runtimeStubs.set(
				'svelte/server',
				'const unavailable = () => { throw new Error("Svelte runtime is unavailable in this compiled app."); }; export const render = unavailable;'
			);
			runtimeStubs.set('svelte', 'export default {};');
		}
		if (options.stubAngular) {
			const decoratorStub =
				'const decorator = () => (target) => target; export const Component = decorator; export const Directive = decorator; export const Injectable = decorator; export const NgModule = decorator; export const Pipe = decorator;';
			runtimeStubs.set(
				'@angular/core',
				`${decoratorStub} export class InjectionToken { constructor(description) { this._desc = description; this.ngMetadataName = "InjectionToken"; } toString() { return "InjectionToken " + this._desc; } } export class EnvironmentInjector {} export class ErrorHandler {} export const REQUEST = new InjectionToken("REQUEST"); export const REQUEST_CONTEXT = new InjectionToken("REQUEST_CONTEXT"); export const RESPONSE_INIT = new InjectionToken("RESPONSE_INIT"); export const ENVIRONMENT_INITIALIZER = new InjectionToken("ENVIRONMENT_INITIALIZER"); export const Sanitizer = class {}; export const SecurityContext = {}; export const enableProdMode = () => {}; export const inject = () => undefined; export const provideZonelessChangeDetection = () => []; export const reflectComponentType = () => null; export const Type = Function; export default {};`
			);
			runtimeStubs.set(
				'@angular/common',
				'export const APP_BASE_HREF = "APP_BASE_HREF"; export default {};'
			);
			runtimeStubs.set('@angular/compiler', 'export default {};');
			runtimeStubs.set(
				'@angular/platform-browser',
				'const unavailable = async () => { throw new Error("Angular runtime is unavailable in this compiled app."); }; export const bootstrapApplication = unavailable; export class DomSanitizer {} export const provideClientHydration = () => []; export const withHttpTransferCacheOptions = () => []; export default {};'
			);
			runtimeStubs.set(
				'@angular/platform-server',
				'const unavailable = async () => { throw new Error("Angular runtime is unavailable in this compiled app."); }; export const renderApplication = unavailable; export const provideServerRendering = () => []; export class ɵDominoAdapter { static makeCurrent() {} createHtmlDocument() { return null; } getDefaultDocument() { return null; } } export default {};'
			);
		}
		runtimeStubs.set(
			'svelte/compiler',
			'const unavailable = () => { throw new Error("Svelte source compiler is unavailable in compiled production runtime. Use built manifest page paths."); }; export const compile = unavailable; export const compileModule = unavailable; export const preprocess = unavailable;'
		);
		if (options.stubVue) {
			runtimeStubs.set(
				'vue',
				'const unavailable = () => { throw new Error("Vue runtime is unavailable in this compiled app."); }; export const createSSRApp = unavailable; export const h = unavailable; export default {};'
			);
			runtimeStubs.set(
				'vue/server-renderer',
				'const unavailable = async () => { throw new Error("Vue runtime is unavailable in this compiled app."); }; export const renderToString = unavailable;'
			);
		}
		runtimeStubs.set(
			'@vue/compiler-sfc',
			'const unavailable = () => { throw new Error("Vue source compiler is unavailable in compiled production runtime. Use built manifest page paths."); }; export const compileScript = unavailable; export const compileStyle = unavailable; export const compileTemplate = unavailable; export const parse = unavailable;'
		);
		runtimeStubs.set(
			'typescript',
			'const unavailable = () => { throw new Error("TypeScript compiler APIs are unavailable in compiled production runtime. Use built manifest page paths."); }; export const transpileModule = unavailable; export const createProgram = unavailable; export default {};'
		);

		// The second AOT pass follows the lazy linker imports left in the
		// production bundle. Source compilation already ran during the build.
		if (options.aot) {
			for (const name of [
				'@angular/compiler-cli',
				'@angular/compiler-cli/linker',
				'@angular/compiler-cli/linker/babel'
			]) {
				runtimeStubs.set(
					name,
					'throw new Error("Angular source compilation is unavailable in the AOT runtime."); export default {};'
				);
			}
		}
		registerDebugStub(bld);
		const runtimeStubFilter = new RegExp(
			`^(${Array.from(runtimeStubs.keys()).map(escapeRegex).join('|')})$`
		);
		bld.onResolve({ filter: runtimeStubFilter }, (args) => ({
			namespace: 'absolute-compile-stub',
			path: args.path
		}));
		bld.onLoad(
			{ filter: runtimeStubFilter, namespace: 'absolute-compile-stub' },
			(args) => ({
				contents: runtimeStubs.get(args.path) ?? 'export {};',
				loader: 'js'
			})
		);
		bld.onLoad({ filter: /\.(svelte|vue)$/ }, () => ({
			contents: 'export default {}',
			loader: 'js'
		}));
		bld.onLoad({ filter: /devBuild\.(ts|js)$/ }, () => ({
			contents: 'export const devBuild = () => {}',
			loader: 'js'
		}));
		bld.onLoad({ filter: /core\/build\.(ts|js)$/ }, () => ({
			contents: 'export const build = () => ({})',
			loader: 'js'
		}));
		bld.onLoad({ filter: /src\/build\.(ts|js)$/ }, () => ({
			contents:
				'export const build = () => ({}); export const devBuild = () => {};',
			loader: 'js'
		}));
		bld.onLoad({ filter: /plugins\/hmr\.(ts|js)$/ }, () => ({
			contents: 'export const hmr = () => (app) => app;',
			loader: 'js'
		}));
		bld.onLoad(
			{
				filter: /dev\/(assetStore|clientManager|webSocket|moduleVersionTracker|buildHMRClient|serverEntryWatcher)\.ts$/
			},
			() => ({
				contents:
					'export const startServerEntryWatcher = () => {}; export const isAtomicWriteTemp = () => false;',
				loader: 'js'
			})
		);
		bld.onLoad({ filter: /dev\/moduleServer\.(ts|js)$/ }, () => ({
			contents: 'export {};',
			loader: 'js'
		}));
		bld.onLoad(
			{ filter: /build\/compile(Svelte|Vue|Angular)\.(ts|js)$/ },
			() => ({
				contents:
					'const unavailable = async () => { throw new Error("Framework source compiler fallback is unavailable in compiled production runtime. Use built manifest page paths."); }; export const compileSvelte = unavailable; export const compileVue = unavailable; export const compileAngularFileJIT = unavailable; export const compileAngularFile = unavailable; export const compileAngularFiles = unavailable; export const compileAngular = unavailable;',
				loader: 'js'
			})
		);
		bld.onLoad(
			{ filter: /cli\/(telemetryEvent|scripts\/telemetry)\.ts$/ },
			() => ({
				contents:
					'export const sendTelemetryEvent = () => {}; export const getTelemetryConfig = () => null; export const telemetry = () => {};',
				loader: 'js'
			})
		);
		bld.onLoad(
			{
				filter: /react-dom-server-legacy\.browser\.(production|development)\.js$/
			},
			() => ({
				contents:
					'exports.renderToString = undefined; exports.renderToStaticMarkup = undefined;',
				loader: 'js'
			})
		);
		bld.onResolve({ filter: /^react\/jsx-dev-runtime$/ }, () => ({
			path: jsxDevRuntimeCompatPath
		}));
		bld.onLoad({ filter: /\.ts$/ }, async (args) => {
			if (args.path.includes('node_modules')) return undefined;
			const normalizedPath = args.path.replace(/\\/g, '/');
			if (normalizedPath.includes('/src/angular/')) return undefined;
			const text = await Bun.file(args.path).text();
			// Stub real Angular component sources so the (React/Vue/Svelte)
			// server bundle doesn't pull in externalized Angular. Strip strings
			// + comments first so docs/examples that merely mention `@Component`
			// in text aren't false-flagged. The raw check is a cheap fast-path
			// that avoids the lexer for unrelated files.
			if (
				text.includes('@Component') &&
				stripStringsAndComments(text).includes('@Component')
			) {
				return { contents: 'export default {}', loader: 'js' };
			}

			return undefined;
		});
	}
});

// ── Main compile command ────────────────────────────────────────
export const compile = async (
	serverEntry: string,
	outdir?: string,
	outfile?: string,
	configPath?: string,
	target?: string,
	aot = false,
	reuseKey?: string,
	mapOptions?: MapOptions
) => {
	if (aot && mapOptions)
		throw new Error('Private dependency maps require JIT.');
	if (aot && !/^1\.5\./.test(Bun.version))
		throw new Error(
			'Experimental --aot requires Bun 1.5. Use --jit with older runtimes.'
		);
	const resolvedOutdir = resolve(outdir ?? 'dist');
	const privateMaps =
		mapOptions && dependencyMaps(mapOptions, resolvedOutdir);

	await withBuildDirectoryLock(resolvedOutdir, () =>
		withBuildMeasurement(
			process.cwd(),
			/^(1|true|yes)$/i.test(process.env.ABSOLUTE_BUILD_TRACE ?? ''),
			() =>
				compileUnlocked(
					serverEntry,
					resolvedOutdir,
					outfile,
					configPath,
					target,
					aot,
					reuseKey,
					privateMaps
				)
		)
	);
};

// A standalone compile crosses several allocation-heavy stages in one process.
// Reclaim each stage's dead temporary strings/buffers before starting the next;
// development/HMR keeps its normal cache lifetime and never calls this helper.
const releaseCompileMemory = (
	journal: ReturnType<typeof createBuildJournal>,
	name: string
) => {
	journal({ event: 'compile-memory-release-start', name });
	const startedAt = performance.now();
	Bun.gc(true);
	journal({
		durationMs: performance.now() - startedAt,
		event: 'compile-memory-release-end',
		name
	});
};

/* The target from `--target`, else `compile.target`. A value naming no
 * platform stops the command before the build rather than after it. */
const resolveCompileTarget = (
	given: string | undefined,
	configured: string | undefined
) => {
	const value = given ?? configured;
	if (value === undefined) return undefined;
	const target = parseCompileTarget(value);
	if (!target) {
		console.error(
			cliTag(
				'\x1b[31m',
				`Unknown compile target "${value}". Use one of: ${COMPILE_TARGET_EXAMPLES}, optionally with -baseline or -modern (then -musl on Linux), with or without Bun's bun- prefix.`
			)
		);
		process.exit(1);
	}

	return target;
};

/* Before a cross-compile: the native addons the executable would embed
 * built for this machine (compileTarget.ts). */
const warnAboutHostNativeAddons = (
	target: CompileTarget,
	resolvedOutdir: string,
	buildConfig: BuildConfig
) => {
	const embedded = collectFiles(resolvedOutdir)
		.filter((file) => file.endsWith('.node'))
		.map((file) => relative(resolvedOutdir, file))
		.sort();
	const declared = resolveCompileNativeAssets(buildConfig).map(
		(asset) => asset.import
	);
	for (const line of crossCompileNativeWarning(target, embedded, declared))
		console.warn(cliTag('\x1b[33m', line));
};

const compileUnlocked = async (
	serverEntry: string,
	resolvedOutdir: string,
	outfile?: string,
	configPath?: string,
	givenTarget?: string,
	aot = false,
	reuseKey?: string,
	privateMaps?: MapCollector
) => {
	// Runtime packages copied for a previous standalone build are not regular
	// build outputs, so core build cleanup does not remove them. Leaving them in
	// place makes Bun see the same package both as an embedded `type: "file"`
	// asset and as a JavaScript dependency of the generated compile entrypoint.
	// Start each compile with an empty runtime-package tree so incremental local
	// compiles have the same module graph as clean release builds.
	rmSync(join(resolvedOutdir, 'node_modules'), {
		force: true,
		recursive: true
	});

	// Pick a guaranteed-free port for the private pre-render server. PORT belongs
	// to the eventual application runtime and is commonly loaded from `.env`; it
	// must not turn that temporary compiler detail into a fixed-port collision.
	// COMPILE_PORT remains the deliberate diagnostic override, while zero/unset
	// asks the OS for an available port.
	const configuredPrerenderPort = Number(env.COMPILE_PORT);
	const prerenderPort =
		configuredPrerenderPort > 0
			? configuredPrerenderPort
			: await findFreePort();
	killStaleProcesses(prerenderPort);

	const entryName = basename(serverEntry).replace(/\.[^.]+$/, '');
	const requestedOutfile = resolve(outfile ?? 'compiled-server');

	// A prior standalone compile leaves its server bundle in the asset directory.
	// Remove compiler-owned outputs before build() compresses public assets: on a
	// large application the stale server bundle alone can exceed 200 MiB.
	for (const suffix of ['', '.br', '.gz', '.map']) {
		rmSync(join(resolvedOutdir, `${entryName}.js${suffix}`), {
			force: true
		});
	}
	rmSync(join(resolvedOutdir, '_compile_entrypoint.ts'), { force: true });

	const absoluteVersion = resolvePackageVersion([
		resolve(import.meta.dir, '..', '..', '..', 'package.json'),
		resolve(import.meta.dir, '..', '..', 'package.json')
	]);

	compileBanner(absoluteVersion);

	const totalStart = performance.now();
	const journal = createBuildJournal(
		process.cwd(),
		/^(1|true|yes)$/i.test(env.ABSOLUTE_BUILD_TRACE ?? '')
	);
	journal({ event: 'compile-stage', name: 'assets' });

	rmSync(join(resolvedOutdir, '_absolute', 'assets'), {
		force: true,
		recursive: true
	});

	// ── Step 1: Build assets ────────────────────────────────────
	const buildConfig = await loadConfig(configPath);
	// Before anything is built, so a mistyped target costs nothing.
	const target = resolveCompileTarget(
		givenTarget,
		buildConfig.compile?.target
	);
	if (aot && target)
		throw new Error(
			'AOT uses the host runtime. Remove the compile target or pass --jit to cross-compile.'
		);
	const resolvedOutfile = compileOutfileFor(requestedOutfile, target);
	const aotAllowCodeFromDisk =
		aot && buildConfig.compile?.aotAllowCodeFromDisk === true;
	if (aotAllowCodeFromDisk)
		console.warn(
			'AOT disk code enabled for both outputs. Deploy only trusted, separately verified plugins.'
		);
	let reuse: ReturnType<typeof startAotReuse> | undefined;
	if (aot && reuseKey)
		try {
			reuse = startAotReuse({
				aotAllowCodeFromDisk,
				compiler: import.meta.path,
				dist: resolvedOutdir,
				entry: serverEntry,
				key: reuseKey,
				outfile: resolvedOutfile,
				...(configPath ? { config: configPath } : {})
			});
		} catch (error) {
			console.warn('AOT reuse unavailable', error);
		}
	const buildStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', 'Building assets'));

	buildConfig.buildDirectory = resolvedOutdir;
	buildConfig.mode = 'production';
	if (buildConfig.mobile)
		installAbsoluteMobileAuthEnvironment(
			process.cwd(),
			normalizeAbsoluteMobileConfig(buildConfig.mobile, process.cwd())
		);

	let fileGraph: FileRouteGraph | undefined;
	try {
		const build = await resolveBuildModule([
			resolve(import.meta.dir, '..', '..', 'core', 'build'),
			resolve(import.meta.dir, '..', 'build')
		]);
		if (!build) throw new Error('Could not locate build module');
		fileGraph = fileGraphOf(await build(buildConfig));
	} catch (err) {
		console.error(cliTag('\x1b[31m', 'Build step failed.'));
		console.error(err);
		process.exit(1);
	}

	console.log(
		` \x1b[2m(${getDurationString(performance.now() - buildStart)})\x1b[0m`
	);

	prepareCompiledClientGraph(
		resolvedOutdir,
		`${entryName}.js`,
		buildConfig.publicDirectory,
		resolve(process.cwd(), 'sourcemaps')
	);

	if (reuse) orderAotManifest(resolvedOutdir);
	releaseCompileMemory(journal, 'after-assets');

	// ── Step 2: Bundle production server ────────────────────────
	journal({ event: 'compile-stage', name: 'server-bundle' });
	const bundleStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', 'Bundling production server'));

	const userSourceRoots = [
		buildConfig.reactDirectory,
		buildConfig.svelteDirectory,
		buildConfig.vueDirectory,
		buildConfig.angularDirectory,
		buildConfig.htmlDirectory,
		buildConfig.htmxDirectory
	].filter((dir): dir is string => Boolean(dir));

	// Rewrite the island registry's eager cross-framework component imports to
	// lazy `{ source, export }` definitions (see start.ts / islandRegistryTransform.ts).
	const islandRegistrySpec = buildConfig.islands?.registry;
	const islandInfo = islandRegistrySpec
		? await loadIslandRegistryBuildInfo(resolve(islandRegistrySpec))
		: undefined;
	const islandRegistryPlugin = islandInfo
		? createIslandRegistryDefinitionPlugin(islandInfo)
		: undefined;
	const serverBundleEntryDirectory = join(
		resolvedOutdir,
		'.absolutejs-server-entry'
	);
	mkdirSync(serverBundleEntryDirectory, { recursive: true });
	const typeboxSetupEntry = join(
		serverBundleEntryDirectory,
		'_typebox_setup.ts'
	);
	const serverBundleEntry = join(
		serverBundleEntryDirectory,
		basename(serverEntry)
	);
	writeFileSync(
		typeboxSetupEntry,
		`import { setupTypebox } from 'elysia';
import * as compile from 'typebox/compile';
import * as schema from 'typebox/schema';
import * as system from 'typebox/system';
import * as type from 'typebox/type';
import * as value from 'typebox/value';

setupTypebox({ typebox: { compile, schema, system, type, value } });
`
	);
	if (islandInfo)
		writeFileSync(
			join(serverBundleEntryDirectory, '_islands.ts'),
			await compileIslands(islandInfo)
		);
	writeFileSync(
		serverBundleEntry,
		`import './_typebox_setup';
${islandInfo ? "import './_islands';" : ''}
import * as serverModule from ${JSON.stringify(resolve(serverEntry))};

export const server = serverModule.server ?? serverModule.app ?? serverModule.default;
export default server;
`
	);

	if (aot && buildConfig.compile?.elysiaAot === true) {
		const capture = await captureElysiaRoutes({
			entry: serverBundleEntry,
			env: {
				ABSOLUTE_BUILD_DIR: resolvedOutdir,
				ABSOLUTE_VERSION: absoluteVersion,
				...resolveCompileNativeAssetEnv(buildConfig),
				...(configPath ? { ABSOLUTE_CONFIG: resolve(configPath) } : {})
			}
		});
		journal(registrySummary(compilerRouteRegistry(fileGraph, capture)));
		writeFileSync(
			serverBundleEntry,
			`import './_elysia/_route_manifest.mjs';\n${readFileSync(serverBundleEntry, 'utf8')}`
		);
	}

	const compute = computeTasks(resolvedOutdir);
	const serverBundle = await buildForgivingMissingExports({
		conditions: ['absolute-production'],
		define: {
			...resolveProductionServerDefine(buildConfig),
			'process.env.ABSOLUTE_CAPTURE_ACTIONS': 'undefined'
		},
		entrypoints: [serverBundleEntry],
		external: resolveServerBundleExternals(buildConfig),
		outdir: resolvedOutdir,
		plugins: [
			// React pages are bundled from source here: their imported
			// images and fonts are URLs, as in the build (assetUrlPlugin.ts).
			createAssetUrlPlugin(resolvedOutdir),
			compute.plugin,
			createOptionalPeerPlugin(),
			createReactShimAliasPlugin(),
			createNextPackagesPlugin(),
			...(islandRegistryPlugin ? [islandRegistryPlugin] : []),
			// The same route-page splitting the browser build applies, so
			// the server renders the boundaries the browser hydrates.
			createRoutePagesPlugin(),
			...(buildConfig.mobile
				? [
						createAbsoluteMobileRouteMetadataPlugin({
							entry: resolve(serverEntry)
						})
					]
				: []),
			createElysiaOpenApiTypeboxPlugin(),
			createStubPlugin({
				stubAngular: !buildConfig.angularDirectory,
				stubReact: !buildConfig.reactDirectory,
				stubSvelte: !buildConfig.svelteDirectory,
				stubVue: !buildConfig.vueDirectory
			}),
			createExternalAssetPlugin(resolvedOutdir, userSourceRoots),
			// User-supplied compile plugins (config `compile.plugins`). The
			// escape hatch for bundle-hostile deps under `bun build --compile`:
			// an `onLoad` source rewrite here lets the standalone binary embed
			// packages whose published form the bundler otherwise chokes on.
			// Last so user shims see (and can override) Absolute's transforms.
			...(buildConfig.compile?.plugins ?? []),
			createBunStringRawUnicodePlugin()
		],
		// The bundle is extracted to a content-addressed /tmp path at runtime.
		// Keep its map inline so Bun can report original application source frames
		// without a second extracted artifact or a deployment-side map lookup.
		sourcemap: 'inline',
		// Avoid feeding one large module to Bun's native compiler. Angular's
		// linked vendor imports must stay in the entry for the rewrite below.
		splitting:
			aot &&
			!buildConfig.angularDirectory &&
			Boolean(buildConfig.vueDirectory || buildConfig.svelteDirectory),
		target: 'bun',
		// Mirror start.ts: surface bundle errors as data so the
		// `if (!serverBundle.success)` branch below can print them.
		// Default `throw: true` on newer Bun yields a useless
		// `AggregateError: Bundle failed`.
		throw: false
	});
	rmSync(serverBundleEntryDirectory, { force: true, recursive: true });

	if (!serverBundle.success) {
		serverBundle.logs.forEach((log) => console.error(log));
		console.error(cliTag('\x1b[31m', 'Server bundle failed.'));
		process.exit(1);
	}

	const outputPath = resolve(resolvedOutdir, `${entryName}.js`);
	if (!existsSync(outputPath)) {
		console.error(
			cliTag('\x1b[31m', `Expected output not found: ${outputPath}`)
		);
		process.exit(1);
	}

	// Rewrite the user server bundle's bare `@angular/*` imports to vendor
	// file paths — same fix as in `start.ts`. Without this, the standalone
	// executable's server bundle resolves `@angular/core` from node_modules
	// at startup while SSR page bundles import from vendor, producing the
	// dual-package NG0201 hazard. Use paths relative to the bundle so the
	// rewrite survives the executable extracting itself into a temp dir.
	if (existsSync(resolve(resolvedOutdir, 'angular', 'vendor', 'server'))) {
		const vendorDir = resolve(
			resolvedOutdir,
			'angular',
			'vendor',
			'server'
		);
		const vendorEntries = readdirSync(vendorDir).filter((fileName) =>
			fileName.endsWith('.js')
		);
		const angularServerVendorPaths: Record<string, string> = {};
		for (const file of vendorEntries) {
			const stem = file.replace(/\.js$/, '');
			const [scope, ...rest] = stem.split('_');
			if (scope !== 'angular' || rest.length === 0) continue;
			const specifier = `@angular/${rest.join('/')}`;
			const relPath = relative(
				dirname(outputPath),
				resolve(vendorDir, file)
			);
			angularServerVendorPaths[specifier] = relPath.startsWith('.')
				? relPath
				: `./${relPath}`;
		}
		if (Object.keys(angularServerVendorPaths).length > 0) {
			const { rewriteImports } = await import(
				'../../build/rewriteImports'
			);
			await rewriteImports([outputPath], angularServerVendorPaths);
		}
	}

	console.log(
		` \x1b[2m(${getDurationString(performance.now() - bundleStart)})\x1b[0m`
	);

	const computeFiles = await compute.emit();
	copyServerRuntimeAssetReferences(resolvedOutdir);

	releaseCompileMemory(journal, 'before-prerender');

	// ── Step 3: Pre-render all pages ────────────────────────────
	journal({ event: 'compile-stage', name: 'prerender' });
	const prerenderStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', 'Pre-rendering pages'));
	rmSync(join(resolvedOutdir, '_prerendered'), {
		force: true,
		recursive: true
	});

	// Compile always pre-renders all routes
	const staticConfig = withStaticLocales(
		buildConfig.static,
		buildConfig.i18n
	) ?? { routes: 'all' as const };

	const prerenderResult = await prerenderWithServer(
		outputPath,
		prerenderPort,
		resolvedOutdir,
		staticConfig,
		{
			ABSOLUTE_BUILD_DIR: resolvedOutdir,
			ABSOLUTE_VERSION: absoluteVersion,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			...resolveCompileNativeAssetEnv(buildConfig),
			...(configPath ? { ABSOLUTE_CONFIG: configPath } : {})
		},
		undefined,
		staticRouteExpander(buildConfig)
	);

	const prerenderMap = prerenderResult.routes;
	if (reuse)
		prepareAotPages(
			resolvedOutdir,
			prerenderMap.values(),
			buildConfig.static?.revalidate
		);

	console.log(
		` \x1b[2m(${prerenderMap.size} pages, ${getDurationString(performance.now() - prerenderStart)})\x1b[0m`
	);
	for (const failure of prerenderResult.failures) {
		console.warn(cliTag('\x1b[33m', formatPrerenderFailure(failure)));
	}
	for (const warning of prerenderResult.warnings) {
		console.warn(cliTag('\x1b[33m', formatPrerenderWarning(warning)));
	}

	// JIT resolves imports from the extracted tree. AOT follows the literal
	// page and server imports at build time, so let Bun resolve their
	// original packages. Copying them also embeds a second dependency tree.
	if (!aot) {
		copyFrameworkRuntimePackages(buildConfig, resolvedOutdir);
		rewriteRuntimeModuleSpecifiers(resolvedOutdir);
	}
	// The standalone executable relocates this bundle into a generated /tmp
	// directory. Make map sources absolute before embedding so runtime stacks
	// keep their original project paths instead of resolving as /tmp/server.ts.
	releaseCompileMemory(journal, 'before-server-sourcemap-rebase');
	rebaseInlineSourceMap(outputPath);
	if (buildConfig.mobile) {
		await finalizeAbsoluteMobileCompatibilityBuild({
			buildDirectory: resolvedOutdir,
			...(configPath ? { configPath } : {}),
			mobile: buildConfig.mobile,
			producerPath: outputPath,
			projectRoot: process.cwd()
		});
	}

	if (target && isCrossCompile(target))
		warnAboutHostNativeAddons(target, resolvedOutdir, buildConfig);

	// ── Step 4: Generate compile entrypoint ─────────────────────
	journal({ event: 'compile-stage', name: 'entrypoint' });
	const compileStart = performance.now();
	process.stdout.write(
		cliTag(
			'\x1b[36m',
			aot
				? 'Compiling experimental AOT standalone and shared program'
				: 'Compiling standalone executable (JIT)'
		)
	);

	const entrypointPath = join(resolvedOutdir, '_compile_entrypoint.ts');
	const result = await withEmbeddedPayloadDirectory(
		async (payloadDirectory) => {
			const entrypointCode = await generateEntrypoint(
				resolvedOutdir,
				serverEntry,
				prerenderMap,
				absoluteVersion,
				buildConfig,
				computeFiles,
				payloadDirectory,
				aot,
				serverBundle.outputs
					.filter((output) => aot && output.kind === 'chunk')
					.map((output) =>
						relative(resolvedOutdir, output.path).replaceAll(
							'\\',
							'/'
						)
					),
				privateMaps
			);

			await Bun.write(entrypointPath, entrypointCode);
			const workerEntry =
				aot &&
				computeWorkerEntry(
					resolvedOutdir,
					computeFiles,
					entrypointPath
				);
			const workerPath = join(payloadDirectory, 'worker-entry.ts');
			if (workerEntry) await Bun.write(workerPath, workerEntry);
			mkdirSync(dirname(resolvedOutfile), { recursive: true });

			// ── Step 5: Compile binary ──────────────────────────────────
			releaseCompileMemory(journal, 'before-binary');
			journal({ event: 'compile-stage', name: 'standalone-binary' });

			let receipt:
				| Awaited<ReturnType<NonNullable<typeof reuse>>>
				| undefined;
			const diskOptions = aotAllowCodeFromDisk
				? { aotAllowCodeFromDisk }
				: {};
			const buildBinary = (options: {
				runtime?: boolean;
				outfile: string;
				target?: Bun.Build.CompileTarget;
			}) =>
				Bun.build({
					compile: { ...options, ...diskOptions },
					define: resolveProductionServerDefine(buildConfig),
					entrypoints: [
						workerEntry && options.runtime
							? workerPath
							: entrypointPath
					],
					plugins: [
						...(receipt ? [receipt.observer] : []),
						...(aot
							? [
									serverAotPlugin(
										resolvedOutdir,
										computeFiles,
										[
											outputPath,
											...serverBundle.outputs
												.filter(
													(output) =>
														output.kind === 'chunk'
												)
												.map((output) => output.path)
										],
										Boolean(workerEntry && options.runtime)
									)
								]
							: []),
						createStubPlugin({
							aot,
							stubAngular: !buildConfig.angularDirectory,
							stubReact: !buildConfig.reactDirectory,
							stubSvelte: !buildConfig.svelteDirectory,
							stubVue: !buildConfig.vueDirectory
						}),
						createBunStringRawUnicodePlugin()
					],
					target: 'bun',
					// Like the server bundle above: report failures as data so each log
					// is printed below, rather than a bare `AggregateError: Bundle failed`.
					throw: false
				});
			if (aot) {
				if (reuse)
					try {
						receipt = await reuse(
							entrypointPath,
							payloadDirectory,
							resolveProductionServerDefine(buildConfig),
							Object.values(
								resolveCompileNativeAssetEnv(buildConfig)
							)
						);
					} catch (error) {
						console.warn('AOT reuse unavailable', error);
					}

				return buildAotPair(resolvedOutfile, buildBinary, receipt);
			}

			const buildJit = (path: string) =>
				buildBinary(
					target
						? { outfile: path, target: target.bun }
						: { outfile: path }
				);

			return privateMaps
				? privateMaps.build(
						resolvedOutfile,
						target?.bun ??
							`bun-${process.platform}-${process.arch}`,
						buildJit
					)
				: buildJit(resolvedOutfile);
		}
	);

	if (!result.success) {
		result.logs.forEach((log) => console.error(log));
		console.error(cliTag('\x1b[31m', 'Compilation failed.'));
		process.exit(1);
	}

	console.log(
		` \x1b[2m(${getDurationString(performance.now() - compileStart)})\x1b[0m`
	);

	// Clean up generated files
	try {
		unlinkSync(entrypointPath);
	} catch {
		/* best-effort */
	}

	journal({ event: 'compile-stage', name: 'complete' });
	// ── Done ────────────────────────────────────────────────────
	const BYTES_PER_MB = 1_048_576;
	const size = (Bun.file(resolvedOutfile).size / BYTES_PER_MB).toFixed(0);
	const totalDuration = getDurationString(performance.now() - totalStart);

	console.log(
		cliTag(
			'\x1b[32m',
			`Compiled to ${resolvedOutfile} (${size}MB) in ${totalDuration}`
		)
	);
	console.log(
		cliTag(
			'\x1b[2m',
			target && isCrossCompile(target)
				? `Built for ${target.os}-${target.arch}: run ./${basename(resolvedOutfile)} on that platform.`
				: `Run with: ./${basename(resolvedOutfile)}`
		)
	);

	if (aot)
		console.log(
			cliTag(
				'\x1b[2m',
				`Shared AOT on Linux: absolute run-aot --manifest ${JSON.stringify(`${resolvedOutfile}.aot.json`)} --sha256 <trusted-digest> --runtime ${JSON.stringify(process.execPath)}`
			)
		);
	sendTelemetryEvent('compile:complete', {
		durationMs: Math.round(performance.now() - totalStart),
		entry: serverEntry,
		pages: prerenderMap.size
	});
};
