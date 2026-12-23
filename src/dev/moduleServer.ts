import { vueUiRefs } from '../build/vueUiRefs';
import { preserveVueSymbols } from '../build/vueHmrSymbols';
import { svelteAsyncEnabled } from '../build/svelteCompileSettings';
import { mdxFrameworkOf, mdxModule } from '../build/mdxModule';
import {
	ASSET_URL_EXTENSIONS,
	ASSET_URL_FILTER,
	assetUrlModule,
	emitAsset
} from '../build/assetUrlPlugin';
import { isAbsoluteCustomElement } from '../utils/vueCustomElements';
import { CLIENT_MODULE_PREFIX, clientModuleBootstrap } from './clientModuleHmr';
import {
	BASE_36_RADIX,
	HTTP_STATUS_NOT_FOUND,
	UNFOUND_INDEX
} from '../constants';
import { lowerSvelteRoutePages } from '../svelte/lowerRoutePages';
import { compileReactSource } from '../build/reactCompiler';
import { transformReactRouteSource } from '../build/reactRouteSource';
import {
	annotateJsxSources,
	sourceLocationsEnabled
} from './jsxSourceLocations';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	resolve,
	relative
} from 'node:path';
import { decodeSrcPath, encodeSrcPath } from './srcPath';
import {
	type SvgComponentDirectories,
	svgComponentFrameworkOf,
	svgComponentModule
} from '../build/svgComponentModule';
import { inlineCssImports } from '../build/inlineCssImports';
import { importFromProject } from '../build/importFromProject';
import { resolvePackageImport } from '../build/resolvePackageImport';
import { resolveVueFeatureFlags } from '../build/resolveBuildMode';
import { addAutoRouterSetupApp } from '../build/vueAutoRouterTransform';
import { buildIslandMetadataExports } from '../islands/sourceMetadata';
import { isFile } from '../utils/isFile';
import { toKebab } from '../utils/stringModifiers';
import { loadVueCompiler } from '../utils/vueCompiler';
import {
	compileStyleSource,
	createSvelteStylePreprocessor,
	isStylePath
} from '../build/stylePreprocessor';
import {
	createAwaitScopeClassCapture,
	lowerSvelteAwaitSlotSyntax
} from '../svelte/lowerAwaitSlotSyntax';
import { lowerSvelteHydrateSyntax } from '../svelte/lowerHydrateSyntax';
import { lowerSvelteIslandSyntax } from '../svelte/lowerIslandSyntax';
import { lazyModuleRegistration } from '../svelte/router/lazyModule';
import type { DevPageEntry, StylePreprocessorConfig } from '../../types/build';
import type { BindingMetadata, SFCDescriptor } from '@vue/compiler-sfc';
import { logPageBuild, logWarn } from '../utils/logger';
import {
	getInvalidationVersion,
	getTransformed,
	invalidate,
	setTransformed
} from './transformCache';
import type { DevPageWarmer } from '../core/requestContext';
import { logStartupTimingBlock } from '../utils/startupTimings';
import {
	createPageProbe,
	isPageBuilt,
	resolveLazyPageEntry
} from './lazyPages';

const SRC_PREFIX = '/@src/';

// Everything this server emits runs in a browser, where `require` is not a
// global — so pin it to `undefined` for every transpile.
//
// Without this, Bun constant-folds `typeof require !== "undefined"` to TRUE
// no matter what `target` says (oven-sh/bun#38202), then drops the dead
// branches. That rewrites the standard esbuild/Bun `__require` interop shim,
// which every bundler emits and guards exactly so it is browser-safe:
//
//   var __require = ((x) => typeof require !== "undefined" ? require : …)(…)
//
// into an unguarded `var __require = ((x) => require)(…)`, which throws
// `ReferenceError: require is not defined` the moment the module is evaluated.
// `Bun.build` leaves that shim alone, so this only ever broke the dev server
// while production bundles were fine. Defining `require` makes the same guard
// fold to the browser branch instead, which is what target:'browser' should
// have done.
//
// `define` only substitutes FREE identifiers, so a local
// `const require = createRequire(…)`, a `require` parameter, and a `.require`
// property are all left alone.
//
// Vue's compile-time feature flags are pinned too: packages served raw from
// node_modules (vue-router's ESM build) read them as free globals.
const BROWSER_DEFINE: Record<string, string> = {
	require: 'undefined',
	...resolveVueFeatureFlags(true)
};

const jsTranspiler = new Bun.Transpiler({
	define: BROWSER_DEFINE,
	loader: 'js',
	trimUnusedImports: true
});

// Decorated modules (Angular `@Component`/`@Injectable`/`@Input`, etc.)
// must compile with legacy TypeScript decorators so Bun emits the
// `__legacyDecorateClassTS`/`__legacyMetadataTS` helpers that the
// virtual `bun:wrap` module below provides. Without this the transpiler
// defaults to the standard TC39 decorator transform and emits
// `__decorateElement`/`__decoratorStart`/… which bun:wrap doesn't export,
// breaking decorated modules in the browser. Bun.Transpiler doesn't read
// the consumer's tsconfig, so set it explicitly. Files without decorators
// transpile identically either way.
// Passed as a JSON string because Bun honors these compilerOptions at
// runtime but omits them from its `TSConfig` typings.
const legacyDecoratorTsconfig = JSON.stringify({
	compilerOptions: {
		emitDecoratorMetadata: true,
		experimentalDecorators: true
	}
});

// Shared transpiler for TypeScript files — trimUnusedImports strips
// type-only imports so the browser doesn't request unnecessary modules
// Separate transpilers for .ts and .tsx — using 'tsx' for .ts files
// causes parse errors on TypeScript generics like <T> (interpreted as JSX).
const tsTranspiler = new Bun.Transpiler({
	define: BROWSER_DEFINE,
	loader: 'ts',
	trimUnusedImports: true,
	tsconfig: legacyDecoratorTsconfig
});

const tsxTranspiler = new Bun.Transpiler({
	define: BROWSER_DEFINE,
	loader: 'tsx',
	trimUnusedImports: true,
	tsconfig: legacyDecoratorTsconfig
});

const TRANSPILABLE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);

// Regex to find all export names in original TypeScript source
const ALL_EXPORTS_RE =
	/export\s+(?:type|interface|const|let|var|function|class|enum|abstract\s+class)\s+(\w+)/g;

// Strip string/template literal contents so regex doesn't match
// export declarations inside code examples embedded as strings.
const STRING_CONTENTS_RE =
	/`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/gs;

// After transpilation, type exports are stripped. Inject stubs so
// importing modules can resolve the names (as undefined).
const preserveTypeExports = (
	originalSource: string,
	transpiled: string,
	valueExports: string[]
) => {
	const codeOnly = originalSource.replace(STRING_CONTENTS_RE, '""');
	const allExports: string[] = [];
	let match;
	ALL_EXPORTS_RE.lastIndex = 0;
	while ((match = ALL_EXPORTS_RE.exec(codeOnly)) !== null) {
		if (match[1]) allExports.push(match[1]);
	}

	const valueSet = new Set(valueExports);
	const typeExports = allExports.filter((exp) => !valueSet.has(exp));

	if (typeExports.length === 0) return transpiled;

	const stubs = typeExports
		.map((name) => `export const ${name} = undefined;`)
		.join('\n');

	return `${transpiled}\n${stubs}\n`;
};
// Try known extensions to resolve an extensionless path. Returns
// the original path if none match (existsSync-based probing). Falls
// back to `<srcPath>/index.<ext>` so `import "../state"` resolves to
// `state/index.ts` (Node's directory-module resolution).
const resolveRelativeExtension = (
	srcPath: string,
	projectRoot: string,
	extensions: string[]
) => {
	const directHit = extensions.find((ext) =>
		existsSync(resolve(projectRoot, srcPath + ext))
	);
	if (directHit) return srcPath + directHit;

	const indexHit = extensions.find((ext) =>
		existsSync(resolve(projectRoot, srcPath, `index${ext}`))
	);
	if (indexHit) return `${srcPath}/index${indexHit}`;

	return srcPath;
};

const IMPORT_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.svelte', '.vue'];
const SIDE_EFFECT_EXTENSIONS = [
	'.tsx',
	'.ts',
	'.jsx',
	'.js',
	'.css',
	'.svelte',
	'.vue'
];
const MODULE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.svelte', '.vue'];
const RESOLVED_MODULE_EXTENSIONS = new Set([
	...IMPORT_EXTENSIONS,
	...SIDE_EFFECT_EXTENSIONS,
	'.mjs',
	'.css'
]);

const REACT_EXTENSIONS = new Set(['.tsx', '.jsx']);

type ModuleServerConfig = {
	projectRoot: string;
	vendorPaths: Record<string, string>;
	frameworkDirs?: {
		angular?: string;
		react?: string;
		svelte?: string;
		vue?: string;
	};
	stylePreprocessors?: StylePreprocessorConfig;
};

const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* The rewrite regexes below cannot tell a real import statement from
   import-looking text inside a string literal (e.g. documentation sites
   embedding code samples in template literals — any `from 'pkg'` in the
   sample was rewritten to a /@src/ dev URL, corrupting the displayed code
   and breaking SSR hydration). Gate every rewrite on the set of specifiers
   the native parser reports as actual imports of the file: a specifier
   that only appears inside a string is not in the set and is left alone. */
const importScanTranspiler = new Bun.Transpiler({ loader: 'tsx' });

const scanRealImportSpecifiers = (code: string) => {
	try {
		return new Set(
			importScanTranspiler.scanImports(code).map((entry) => entry.path)
		);
	} catch {
		// Unparseable content — disable the gate and rewrite as before.
		return null;
	}
};

/** The named bindings of an import clause, so a stub can export exactly what
 *  the importer expects. Aliases keep the source name (`{ a as b }` needs `a`
 *  exported); a namespace or default import needs nothing extra. */
export const importedBindingNames = (clause: string) => {
	const braces = /\{([^}]*)\}/u.exec(clause);
	const inner = braces?.[1];
	if (inner === undefined) return [];

	return inner
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.map(
			(part) => part.replace(/^type\s+/u, '').split(/\s+as\s+/u)[0] ?? ''
		)
		.map((name) => name.trim())
		.filter((name) => /^[A-Za-z_$][\w$]*$/u.test(name));
};

const buildImportRewriter = (vendorPaths: Record<string, string>) => {
	const entries = Object.entries(vendorPaths).sort(
		([a], [b]) => b.length - a.length
	);
	if (entries.length === 0) return null;

	const alt = entries.map(([spec]) => escapeRegex(spec)).join('|');
	const lookup = new Map(entries);

	// Single combined regex for all vendor import patterns:
	// from 'pkg', import 'pkg', import('pkg')
	const vendorRegex = new RegExp(
		`((?:from|import)\\s*["']|import\\s*\\(\\s*["'])(${alt})(["'](?:\\s*[;)]?)?)`,
		'g'
	);

	return { lookup, vendorRegex };
};

// Mtime cache — avoids statSync on every import rewrite.
// Invalidated by the file watcher via invalidateModule().
const mtimeCache = new Map<string, number>();

// Append invalidation version if the file's transform cache was
// cleared (e.g., a downstream import changed). This forces the
// browser to re-fetch even though the file's own mtime is the same.
const buildVersion = (mtime: number, absPath: string) => {
	const invalidationVersion = getInvalidationVersion(absPath);

	return invalidationVersion > 0
		? `${mtime}.${invalidationVersion}`
		: `${mtime}`;
};

// Build a /@src/ URL with the file's mtime as a cache buster.
const srcUrl = (relPath: string, projectRoot: string) => {
	const base = `${SRC_PREFIX}${encodeSrcPath(relPath)}`;
	const absPath = resolve(projectRoot, relPath);

	const cached = mtimeCache.get(absPath);
	if (cached !== undefined)
		return `${base}?v=${buildVersion(cached, absPath)}`;

	try {
		const mtime = Math.round(statSync(absPath).mtimeMs);
		mtimeCache.set(absPath, mtime);

		return `${base}?v=${buildVersion(mtime, absPath)}`;
	} catch {
		return base;
	}
};

// Resolve a relative import specifier to a /@src/ URL path.
// Probes known extensions, resolves .svelte module files.
const resolveRelativeImport = (
	relPath: string,
	fileDir: string,
	projectRoot: string,
	extensions: string[]
) => {
	const absPath = resolve(fileDir, relPath);
	const rel = relative(projectRoot, absPath);
	const extension = extname(rel);
	let srcPath = RESOLVED_MODULE_EXTENSIONS.has(extension)
		? rel
		: resolveRelativeExtension(rel, projectRoot, extensions);

	// Resolve Svelte module files: .svelte → .svelte.ts / .svelte.js
	if (extname(srcPath) === '.svelte') {
		srcPath = relative(
			projectRoot,
			resolveSvelteModulePath(resolve(projectRoot, srcPath))
		);
	}

	return srcUrl(srcPath, projectRoot);
};

// Resolve a bare specifier to a project-relative path. Tries (in order):
//   1. resolvePackageImport — honours `exports` with browser/import conditions
//   2. package.json `module` / `browser` fields — for older deps without
//      `exports` whose ESM entry isn't `main` (e.g. @vue/devtools-api)
//   3. Bun.resolveSync — final fallback (uses `main`, often CJS)
// Returns the relative path on success, or undefined if resolution fails.
// Node.js built-in modules that have no browser equivalent. When server
// code leaks into the dev module graph (e.g., `imageProcessing.ts`
// transitively imported by an Angular browser-bundle helper), bare
// imports like `from "fs"` or `from "node:path"` would otherwise be
// "resolved" by Bun.resolveSync — Bun returns the bare spec back since
// it knows the built-in — and we'd try to serve `/@src/node:path`
// from disk, returning empty MIME and crashing the browser. Treat these
// as unresolvable so the caller falls through to `/@stub/...` and the
// stub generator produces a noop module.
const NODE_BUILTIN_RE =
	/^(?:node:|(?:assert|async_hooks|buffer|child_process|cluster|console|constants|crypto|dgram|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|sys|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib)(?:\/|$))/;

/* The nearest node_modules above a directory that holds a package, as
 * Node and Bun look it up. */
const findInstalledPackage = (
	packageName: string,
	directory: string
): string | undefined => {
	const candidate = join(directory, 'node_modules', packageName);
	if (existsSync(join(candidate, 'package.json'))) return candidate;
	const parent = dirname(directory);

	return parent === directory
		? undefined
		: findInstalledPackage(packageName, parent);
};

const packageNameOf = (specifier: string) => {
	const parts = specifier.split('/');

	return specifier.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
};

/* `searchFrom` is where to look the package up: the app by default, or the
 * real directory of a file inside another package, whose own dependencies a
 * strict install (Bun's isolated linker) keeps out of the app's
 * node_modules. */
const resolveAbsoluteSpecifier = (
	specifier: string,
	projectRoot: string,
	searchFrom = projectRoot
) => {
	if (NODE_BUILTIN_RE.test(specifier)) return undefined;
	const installedAt =
		searchFrom === projectRoot
			? undefined
			: findInstalledPackage(packageNameOf(specifier) ?? '', searchFrom);
	if (searchFrom !== projectRoot && installedAt === undefined)
		return undefined;
	/* Outside the app, a file is served by its real path: a package reached
	 * through two symlinks must still be one module, or its module-level
	 * state splits in two. */
	const served = (path: string) =>
		relative(
			projectRoot,
			searchFrom === projectRoot ? path : realpathSync(path)
		);
	try {
		const fromExports = resolvePackageImport(
			specifier,
			['browser', 'import'],
			installedAt
		);
		if (fromExports) return served(fromExports);

		// Manual ESM-preferring lookup for packages with no `exports` field.
		// `module` and `browser` win over `main` for browser dev contexts —
		// without this, vue-router's `@vue/devtools-api` resolves to the CJS
		// entry which has no ESM named exports and breaks at module load.
		// A subpath that is a directory with its own package.json
		// (`@use-gesture/core/actions`) is looked up the same way.
		try {
			const isScoped = specifier.startsWith('@');
			const parts = specifier.split('/');
			const packageName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
			const subpath = isScoped
				? parts.slice(2).join('/')
				: parts.slice(1).join('/');
			const pkgDir =
				installedAt ??
				resolve(projectRoot, 'node_modules', packageName ?? '');
			const entryDir = subpath ? join(pkgDir, subpath) : pkgDir;
			const pkgJsonPath = join(entryDir, 'package.json');
			if (existsSync(pkgJsonPath)) {
				const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
				const esmEntry =
					(typeof pkg.module === 'string' && pkg.module) ||
					(typeof pkg.browser === 'string' && pkg.browser);
				if (esmEntry) {
					const resolved = resolve(entryDir, esmEntry);
					if (existsSync(resolved)) return served(resolved);
				}
			}
		} catch {
			// Fall through to Bun's resolver.
		}

		return served(Bun.resolveSync(specifier, searchFrom));
	} catch {
		// Resolution failed — caller falls through to stub
		return undefined;
	}
};

/* A bare import the app can't see, looked up from the importing file
 * instead: the framework's own dev client imports its dependencies
 * (@use-gesture/vanilla), which an isolated install keeps beside the
 * framework rather than in the app's node_modules. */
const resolveFromImporter = (
	specifier: string,
	filePath: string,
	projectRoot: string
) => {
	try {
		return resolveAbsoluteSpecifier(
			specifier,
			projectRoot,
			dirname(realpathSync(filePath))
		);
	} catch {
		return undefined;
	}
};

/* A bare import that resolves to nothing is served as an empty stub (right
 * for server-only packages a client file reaches by accident). But a
 * package that just isn't installed where the dev server runs looks the
 * same, and then the page fails later with a confusing error. Say so once
 * per package: what was stubbed, from where, and the likely reason. */
const warnedStubs = new Set<string>();
const warnStubbedImport = (
	specifier: string,
	filePath: string,
	projectRoot: string
) => {
	if (NODE_BUILTIN_RE.test(specifier) || warnedStubs.has(specifier)) return;
	warnedStubs.add(specifier);
	logWarn(
		`"${specifier}" (imported by ${relative(projectRoot, filePath)}) could not be resolved, so the browser gets an empty stub. If it is a package, is it installed where the dev server runs? Restart the dev server after installing it.`
	);
};

/* `./logo.svg?component` (or the absolute path a compiler pointed it
 * back at): the SVG as a component of the importing file's framework,
 * served from `/@svg/<framework>/<path>`. The module server is handed the
 * path alone, so the framework rides in it rather than in a query. */
const SVG_PREFIX = '/@svg/';
const SVG_COMPONENT_IMPORT =
	/((?:from|import)\s*\(?\s*["'])([^"']+\.svg)\?component(["'])/gi;
let svgComponentDirectories: SvgComponentDirectories = {};

const rewriteSvgComponentImports = (
	code: string,
	filePath: string,
	projectRoot: string
) =>
	code.replace(
		SVG_COMPONENT_IMPORT,
		(match, prefix: string, spec: string, suffix: string) => {
			const framework = svgComponentFrameworkOf(
				filePath,
				svgComponentDirectories
			);
			if (!framework) {
				logWarn(
					`${relative(projectRoot, filePath)} imports ${spec}?component, but it is not a React, Svelte, Vue or Angular file, so there is no component for the SVG to become. Import it without ?component for its URL.`
				);

				return match;
			}
			const svgPath = isAbsolute(spec)
				? spec
				: resolve(dirname(filePath), spec);
			const url = srcUrl(
				relative(projectRoot, svgPath).replace(/\\/g, '/'),
				projectRoot
			).replace(SRC_PREFIX, `${SVG_PREFIX}${framework}/`);

			return `${prefix}${url}${suffix}`;
		}
	);

const SVG_FRAMEWORK_PATH = /^\/@svg\/(angular|react|svelte|vue)\/(.+)$/;

/* An absolute path a compiled module imports: code, or an image or font
 * the Angular compiler pointed back at its source (build/assetImports.ts). */
const ABSOLUTE_MODULE_IMPORT = new RegExp(
	`((?:from|import)\\s*["'])(\\/[^"']+\\.(tsx?|jsx?|${ASSET_URL_EXTENSIONS.join('|')}))(["'])`,
	'gi'
);

const rewriteImports = (
	code: string,
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>
) => {
	let result = rewriteSvgComponentImports(code, filePath, projectRoot);

	const realSpecifiers = scanRealImportSpecifiers(code);
	const isRealImport = (specifier: string) =>
		realSpecifiers === null || realSpecifiers.has(specifier);

	// Step 1: Rewrite KNOWN vendor specifiers in a single pass.
	const vendorReplace = (
		_match: string,
		prefix: string,
		specifier: string,
		suffix: string
	) => {
		if (!isRealImport(specifier)) return _match;
		const webPath = rewriter?.lookup.get(specifier);

		return webPath ? `${prefix}${webPath}${suffix}` : _match;
	};

	if (rewriter) {
		rewriter.vendorRegex.lastIndex = 0;
		result = result.replace(rewriter.vendorRegex, vendorReplace);
	}

	// Step 2: Rewrite remaining bare specifiers (unknown packages) to stubs.
	// Line-anchored to avoid matching inside string literals.
	const stubReplace = (
		_match: string,
		prefix: string,
		specifier: string,
		suffix: string
	) => {
		// Skip if already rewritten to a path
		if (specifier.startsWith('/') || specifier.startsWith('.'))
			return _match;

		if (!isRealImport(specifier)) return _match;

		// Try to resolve every bare specifier to a real node_modules path
		// before falling back to a no-op stub. The stub fallback is for
		// genuinely server-only / unresolvable packages; real deps that
		// the user actually installed (vue-router, react-router,
		// svelte-routing, axios, etc.) should hydrate as real modules so
		// they share a Vue/React/etc. instance with the rest of the page.
		const resolved =
			resolveAbsoluteSpecifier(specifier, projectRoot) ??
			resolveFromImporter(specifier, filePath, projectRoot);
		if (resolved) {
			return `${prefix}${srcUrl(resolved, projectRoot)}${suffix}`;
		}

		warnStubbedImport(specifier, filePath, projectRoot);

		// Carry the names this import asked for. A stub that cannot satisfy
		// them is not a fallback: the browser rejects the whole module with
		// "does not provide an export named ...", which kills the bundle and
		// every event handler on the page. The specifier is percent-encoded
		// and so never contains a slash, which keeps the second segment
		// unambiguous, and a stub URL without one still works.
		const requested = importedBindingNames(prefix);
		const namesSegment =
			requested.length > 0
				? `/${encodeURIComponent(requested.join(','))}`
				: '';

		return `${prefix}/@stub/${encodeURIComponent(specifier)}${namesSegment}${suffix}`;
	};

	// Combined: import/export from 'bare', import 'bare' (line-anchored)
	// The clause between `import`/`export` and `from` is matched with
	// [^"'`;]+? rather than [\s\S]+?: it still spans newlines (so multi-line
	// imports like `import {\n  foo\n} from 'pkg'` work), but it can never
	// cross a string literal or statement boundary. Using [\s\S]+? let a
	// top-level `export`/`import` token lazily bridge across transpiled JSX
	// to a later ` from` appearing INSIDE a string (e.g. JSX text ending in
	// the word "from"), corrupting unrelated code with a bogus /@stub/.
	result = result.replace(
		/^((?:import\s+[^"'`;]+?\s+from|export\s+[^"'`;]+?\s+from|import)\s*["'])([^"'./][^"']*)(["'])/gm,
		stubReplace
	);
	// Dynamic: import('bare')
	result = result.replace(
		/(import\s*\(\s*["'])([^"'./][^"']*)(["']\s*\))/g,
		stubReplace
	);

	// Rewrite relative imports to /@src/ absolute paths
	const fileDir = dirname(filePath);
	result = result.replace(
		/(from\s*["'])(\.\.?\/[^"']+)(["'])/g,
		(_match, prefix, relPath, suffix) =>
			isRealImport(relPath)
				? `${prefix}${resolveRelativeImport(relPath, fileDir, projectRoot, IMPORT_EXTENSIONS)}${suffix}`
				: _match
	);

	// Rewrite dynamic relative imports
	result = result.replace(
		/(import\s*\(\s*["'])(\.\.?\/[^"']+)(["']\s*\))/g,
		(_match, prefix, relPath, suffix) =>
			isRealImport(relPath)
				? `${prefix}${resolveRelativeImport(relPath, fileDir, projectRoot, IMPORT_EXTENSIONS)}${suffix}`
				: _match
	);

	// Rewrite side-effect relative imports: import './foo'
	result = result.replace(
		/(import\s*["'])(\.\.?\/[^"']+)(["']\s*;?)/g,
		(_match, prefix, relPath, suffix) =>
			isRealImport(relPath)
				? `${prefix}${resolveRelativeImport(relPath, fileDir, projectRoot, SIDE_EFFECT_EXTENSIONS)}${suffix}`
				: _match
	);

	// Rewrite absolute filesystem paths (from generated index files that
	// import hmrClient, refreshSetup, etc. via absolute paths)
	const rewriteAbsoluteToSrc = (
		_match: string,
		prefix: string,
		absPath: string,
		_ext: string,
		suffix: string
	) => {
		if (absPath.startsWith(projectRoot)) {
			const rel = relative(projectRoot, absPath).replace(/\\/g, '/');

			return `${prefix}${srcUrl(rel, projectRoot)}${suffix}`;
		}
		// An absolute URL the server already serves (`/react/vendor/react.js`)
		// is not a file: leave it. It used to be rewritten to
		// `/@src/../../…/react/vendor/react.js` and only worked because the
		// browser collapsed the `../` back to where it started.
		if (!existsSync(absPath)) return _match;
		// Path outside project root (for example, Bun-linked package files
		// whose realpath points at a sibling workspace). We still rewrite it
		// through /@src/ so the module server can serve it consistently.
		const rel = relative(projectRoot, absPath).replace(/\\/g, '/');

		return `${prefix}${srcUrl(rel, projectRoot)}${suffix}`;
	};
	result = result.replace(ABSOLUTE_MODULE_IMPORT, rewriteAbsoluteToSrc);
	// Same rewrite for dynamic `import('/abs/path.js')` so HMR-injected
	// vendor imports (e.g. `import('@angular/core')` after vendor pass)
	// share the SAME module URL as the static top-level import. Without
	// this, the dynamic and static imports resolve to two different
	// module records and Angular trips NG0201 on token-identity checks.
	result = result.replace(
		/(import\s*\(\s*["'])(\/[^"']+\.(tsx?|jsx?|ts))(["']\s*\))/g,
		rewriteAbsoluteToSrc
	);

	// Rewrite new URL('./relative', import.meta.url) for web workers / assets
	result = result.replace(
		/new\s+URL\(\s*["'](\.\.?\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g,
		(_match, relPath) => {
			const absPath = resolve(fileDir, relPath);
			const rel = relative(projectRoot, absPath);

			return `new URL('${srcUrl(rel, projectRoot)}', import.meta.url)`;
		}
	);

	// Rewrite import.meta.resolve('./relative') for asset/worker references
	result = result.replace(
		/import\.meta\.resolve\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
		(_match, relPath) => {
			const absPath = resolve(fileDir, relPath);
			const rel = relative(projectRoot, absPath);

			return `'${srcUrl(rel, projectRoot)}'`;
		}
	);

	return result;
};

// Use Bun.Transpiler (~0.1ms) instead of Bun.build (~2-150ms) for
// React files. Manually inject $RefreshReg$/$RefreshSig$ calls
// after transpilation.
// Bun.Transpiler uses an auto-generated name for JSX (jsxDEV_XXXXXXXX)
// but doesn't emit the import statement. We need to detect the generated
// name and add the import ourselves.
const JSX_AUTO_RE = /\b(jsxDEV_[a-z0-9]+)\b/;
const JSXS_AUTO_RE = /\b(jsxs_[a-z0-9]+)\b/;
const JSX_PROD_RE = /\b(jsx_[a-z0-9]+)\b/;
const FRAGMENT_RE = /\b(Fragment_[a-z0-9]+)\b/;

const addJsxImport = (code: string) => {
	const imports: string[] = [];

	const jsxDevMatch = JSX_AUTO_RE.exec(code);
	if (jsxDevMatch) {
		imports.push(
			`import { jsxDEV as ${jsxDevMatch[1]} } from "react/jsx-dev-runtime";`
		);
	}

	const jsxsMatch = JSXS_AUTO_RE.exec(code);
	if (jsxsMatch && (!jsxDevMatch || jsxsMatch[1] !== jsxDevMatch[1])) {
		imports.push(
			`import { jsxs as ${jsxsMatch[1]} } from "react/jsx-runtime";`
		);
	}

	const jsxProdMatch = JSX_PROD_RE.exec(code);
	if (jsxProdMatch) {
		imports.push(
			`import { jsx as ${jsxProdMatch[1]} } from "react/jsx-runtime";`
		);
	}

	const fragmentMatch = FRAGMENT_RE.exec(code);
	if (fragmentMatch) {
		imports.push(
			`import { Fragment as ${fragmentMatch[1]} } from "react";`
		);
	}

	if (imports.length === 0) return code;

	return `${imports.join('\n')}\n${code}`;
};

// On stock Bun, reactFastRefresh on Bun.Transpiler is silently ignored
// (oven-sh/bun#32919): the transpiler emits no $RefreshReg$/$RefreshSig$
// calls, so the react-refresh runtime has no per-component registrations
// and HMR cannot perform a state-preserving update. AbsoluteJS's patched
// Bun (`absolute bun-patch install`) carries the fix. See
// docs/REACT_TRANSPILER_BUG.md for the full picture.
//
// BUN-REACT-REFRESH-LEGACY: reactFastRefresh isn't in Bun's published
// Bun.Transpiler typings, so the option type is intersected locally. Use
// Bun's own type once it declares the option.
type ReactTranspilerOptions = ConstructorParameters<
	typeof Bun.Transpiler
>[0] & {
	reactFastRefresh?: boolean;
};

const reactTranspilerOptions: ReactTranspilerOptions = {
	define: BROWSER_DEFINE,
	loader: 'tsx',
	reactFastRefresh: true,
	trimUnusedImports: true
};
const reactTranspiler = new Bun.Transpiler(reactTranspilerOptions);

// BUN-REACT-REFRESH-LEGACY: the probe, isReactFastRefreshSupported and
// warnIfReactFastRefreshUnsupported exist only for stock Bun. Delete them (and
// the stock-Bun fallback in rebuildTrigger.ts) once the minimum Bun has the fix.
// Probe at load time whether the running Bun honors reactFastRefresh on
// Bun.Transpiler. We transpile a tiny component and look for the
// register call that the transform must emit. If absent, the option is
// a no-op (stock Bun) and React HMR can't preserve state.
const probeReactFastRefresh = () => {
	try {
		const probeOptions: ReactTranspilerOptions = {
			loader: 'tsx',
			reactFastRefresh: true
		};
		const probe = new Bun.Transpiler(probeOptions);
		// React Fast Refresh only registers capitalized functions as
		// components; a lower-case or underscore-prefixed probe gets no
		// $RefreshReg$ even on a Bun with the fix, which made this probe
		// report "unsupported" everywhere.
		const out = probe.transformSync(
			'export function AbsoluteRefreshProbe(){return null;}'
		);

		return out.includes('$RefreshReg$');
	} catch {
		return false;
	}
};

const reactFastRefreshSupported = probeReactFastRefresh();

export const isReactFastRefreshSupported = () => reactFastRefreshSupported;

let reactFastRefreshWarningEmitted = false;
// Exported so the HMR pipeline can fire this on the FIRST real React edit
// rather than during dev-startup cache pre-warming. Without that gate, a
// project that only ever edits non-React files still sees the warning,
// because prepare.ts pre-transpiles every framework's source up front.
export const warnIfReactFastRefreshUnsupported = () => {
	if (reactFastRefreshSupported || reactFastRefreshWarningEmitted) return;
	reactFastRefreshWarningEmitted = true;
	logWarn(
		'React edits remount the page instead of keeping component state: ' +
			'this Bun ignores `reactFastRefresh` on Bun.Transpiler ' +
			'(https://github.com/oven-sh/bun/issues/32919). Run ' +
			"`absolute bun-patch install` to use AbsoluteJS's patched Bun, " +
			'which has the fix; `absolute dev` then uses it automatically.'
	);
};

const transformReactFile = (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>
) => {
	// The router's pages load when first shown, as in every build
	// (build/splitRoutePages.ts).
	const written = readFileSync(filePath, 'utf-8');
	const relPath = relative(projectRoot, filePath).replace(/\\/g, '/');
	const ownFile = !filePath.includes('node_modules');
	// Where each element was written, before anything moves (Studio).
	const original =
		ownFile && sourceLocationsEnabled()
			? annotateJsxSources(written, relPath)
			: written;
	// React Compiler last, as in the browser build (build/reactCompiler.ts).
	const raw = ownFile
		? compileReactSource(
				transformReactRouteSource(original, filePath) ?? original,
				filePath
			)
		: original;
	const valueExports = tsxTranspiler.scan(raw).exports;
	let transpiled = reactTranspiler.transformSync(raw);
	transpiled = preserveTypeExports(raw, transpiled, valueExports);

	// Bun.Transpiler auto-generates JSX function names (jsxDEV_XXXXXXXX)
	// but doesn't emit the import — it expects the bundler to resolve it.
	transpiled = addJsxImport(transpiled);

	// The patched transpiler imports register/createSignatureFunctionForTransform
	// from react-refresh/runtime, creating a separate module instance. But the
	// initial bundled index uses window.$RefreshReg$/$RefreshSig$ globals.
	// Replace the import with globals so registrations go to the same runtime.
	transpiled = transpiled.replace(
		/import\s*\{[^}]*\}\s*from\s*["']react-refresh\/runtime["'];?\n?/,
		''
	);
	// Map the aliased names to the window globals
	transpiled = transpiled.replace(
		/\$RefreshReg\$_[a-z0-9]+/g,
		'$RefreshReg$'
	);
	transpiled = transpiled.replace(
		/\$RefreshSig\$_[a-z0-9]+/g,
		'$RefreshSig$'
	);
	// Prepend window global stubs for ESM scope
	transpiled =
		`var $RefreshReg$ = window.$RefreshReg$ || function(){};\n` +
		`var $RefreshSig$ = window.$RefreshSig$ || function(){ return function(t){ return t; }; };\n${
			transpiled
		}`;

	// Bun.Transpiler uses "input.tsx" as the default filename in
	// $RefreshReg$ IDs. Replace with the real relative path so IDs
	// match the initial bundled registration.
	transpiled = transpiled.replace(/\binput\.tsx:/g, `${relPath}:`);
	transpiled += buildIslandMetadataExports(raw);

	return rewriteImports(transpiled, filePath, projectRoot, rewriter);
};

// Use Bun.Transpiler for non-React files (no refresh injection needed)
const transformPlainFile = (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	vueDir?: string
) => {
	const raw = readFileSync(filePath, 'utf-8');
	const ext = extname(filePath);
	const isTS = ext === '.ts' || ext === '.tsx';
	const isTSX = ext === '.tsx' || ext === '.jsx';

	let transpiler = jsTranspiler;
	if (isTSX) transpiler = tsxTranspiler;
	else if (isTS) transpiler = tsTranspiler;
	const valueExports = isTS ? transpiler.scan(raw).exports : [];
	let transpiled = transpiler.transformSync(raw);

	if (isTS) {
		transpiled = preserveTypeExports(raw, transpiled, valueExports);
	}

	transpiled = rewriteImports(transpiled, filePath, projectRoot, rewriter);

	// Vue composable HMR state tracking: wrap exported use* functions
	// so ref values are captured and restored across HMR reloads.
	if (!vueDir || !filePath.startsWith(vueDir)) return transpiled;
	transpiled = preserveVueSymbols(transpiled, filePath);
	if (!isTS) return transpiled;

	const useExports = valueExports.filter((e) => e.startsWith('use'));
	if (useExports.length === 0) return transpiled;

	return injectComposableTracking(transpiled, filePath, useExports);
};

// Classify a character for brace-counting: returns the new string
// context and whether to skip further processing.
const classifyChar = (
	char: string,
	prevChar: string,
	inString: string | false
): { nextString: string | false; skip: boolean } => {
	if (inString) {
		const closed = char === inString && prevChar !== '\\';

		return { nextString: closed ? false : inString, skip: true };
	}
	if (char === '"' || char === "'" || char === '`')
		return { nextString: char, skip: true };

	return { nextString: false, skip: false };
};

// Find the end of a function expression by counting braces/parens,
// skipping string literals. Returns the index of the trailing ';'.
const findFunctionEnd = (source: string, startPos: number) => {
	let depth = 0;
	let inString: string | false = false;
	for (let idx = startPos; idx < source.length; idx++) {
		const char = source[idx] ?? '';
		const classified = classifyChar(char, source[idx - 1] ?? '', inString);
		inString = classified.nextString;
		if (classified.skip) continue;

		if (char === '{' || char === '(') depth++;
		if (char === '}' || char === ')') depth--;
		if (depth === 0 && char === ';') return idx;
	}

	return startPos;
};

/** Inject HMR state tracking into Vue composable exports.
 *  Wraps each use* export to capture/restore ref values across reloads. */
const injectComposableTracking = (
	code: string,
	filePath: string,
	useExports: string[]
) => {
	const moduleId = JSON.stringify(filePath);

	// Inject the tracking runtime at the top
	const runtime = [
		`var __hmr_cs = (globalThis.__HMR_COMPOSABLE_STATE__ ??= {});`,
		`var __hmr_mid = ${moduleId};`,
		`var __hmr_prev_refs = __hmr_cs[__hmr_mid];`,
		`var __hmr_idx = {};`,
		`__hmr_cs[__hmr_mid] = {};`,
		`function __hmr_wrap(name, fn) {`,
		`  return function() {`,
		`    var idx = (__hmr_idx[name] = (__hmr_idx[name] ?? -1) + 1);`,
		`    var result = fn.apply(this, arguments);`,
		`    if (result && typeof result === "object") {`,
		`      var refs = {};`,
		`      for (var k in result) {`,
		`        var v = result[k];`,
		`        if (v && typeof v === "object" && "value" in v && !v.effect && typeof v.value !== "function") {`,
		`          refs[k] = v;`,
		`        }`,
		`      }`,
		`      (__hmr_cs[__hmr_mid][name] ??= [])[idx] = refs;`,
		`      if (__hmr_prev_refs && __hmr_prev_refs[name] && __hmr_prev_refs[name][idx]) {`,
		`        var old = __hmr_prev_refs[name][idx];`,
		`        for (var k in old) {`,
		`          var nv = result[k];`,
		`          var ov = old[k];`,
		`          if (nv && ov && typeof nv === "object" && "value" in nv && !nv.effect && typeof nv.value === typeof ov.value) {`,
		`            nv.value = ov.value;`,
		`          }`,
		`        }`,
		`      }`,
		`    }`,
		`    return result;`,
		`  };`,
		`}`
	].join('\n');

	let result = `${runtime}\n${code}`;

	// Wrap each use* export with __hmr_wrap.
	// Find the export assignment, then use brace/paren counting to locate
	// the end of the function expression (handles nested braces in the body).
	for (const name of useExports) {
		result = wrapComposableExport(result, name);
	}

	return result;
};

// Find and wrap a single use* export with __hmr_wrap().
const wrapComposableExport = (source: string, name: string) => {
	const marker = new RegExp(
		`export\\s+(?:const|var|let)\\s+${name}\\s*=\\s*`
	);
	const match = marker.exec(source);
	if (!match) return source;

	const insertPos = match.index + match[0].length;
	const endPos = findFunctionEnd(source, insertPos);
	const funcBody = source.slice(insertPos, endPos);

	return `${source.slice(0, insertPos)}__hmr_wrap(${JSON.stringify(name)}, ${funcBody})${source.slice(endPos)}`;
};

// Virtual CSS modules for Svelte's css:'external' mode.
// Keyed by fake path (e.g., /path/to/Counter.svelte.css).
/* Must survive `bun --hot` server re-evaluation (module state resets,
 * globalThis persists). The globalThis-backed transform cache keeps
 * serving cached Svelte components whose code imports virtual
 * `.svelte.css` URLs — if this registry were module-level it would be
 * reborn empty on re-evaluation and those imports would 500 on the
 * next full page load, breaking hydration. */
const svelteExternalCss =
	globalThis.__svelteExternalCss ?? new Map<string, string>();
globalThis.__svelteExternalCss = svelteExternalCss;

// ─── Framework-specific transforms (Svelte, Vue) ────────────
// Cached compiler references — avoid re-importing on every request.
// Pre-set via warmCompilers() at startup to eliminate first-edit spike.
let svelteCompiler: typeof import('svelte/compiler') | null = null;
let vueCompiler: typeof import('@vue/compiler-sfc') | null = null;

const getLoadedSvelteCompiler = () => {
	if (!svelteCompiler) throw new Error('Svelte compiler is not loaded.');

	return svelteCompiler;
};

const getLoadedVueCompiler = () => {
	if (!vueCompiler) throw new Error('Vue compiler is not loaded.');

	return vueCompiler;
};

export const warmCompilers = async (frameworks: {
	svelte?: boolean;
	vue?: boolean;
}) => {
	const [svelteModule, vueModule] = await Promise.all([
		frameworks.svelte ? import('svelte/compiler') : undefined,
		frameworks.vue ? loadVueCompiler() : undefined
	]);
	if (svelteModule) {
		svelteCompiler = svelteModule;
		// JIT-warm the compile function with a trivial component so
		// the first real HMR compile doesn't pay the JIT cost (~60ms).
		svelteModule.compile('<script>let x=$state(0)</script>{x}', {
			css: 'external',
			dev: true,
			filename: '_warm.svelte',
			generate: 'client',
			hmr: true
		});
	}
	if (!vueModule) return;

	vueCompiler = vueModule;
	// Same for Vue — warm compileScript + compileTemplate
	const { descriptor } = vueModule.parse(
		'<script setup>const x=1</script><template>{{x}}</template>',
		{ filename: '_warm.vue' }
	);
	vueModule.compileScript(descriptor, { id: 'w', inlineTemplate: false });
	if (!descriptor.template) return;

	vueModule.compileTemplate({
		filename: '_warm.vue',
		id: 'w',
		source: descriptor.template.content
	});
};

// Compile a .svelte.ts module file — transpile TS, then compileModule.
const compileSvelteModule = (raw: string, filePath: string) => {
	const compiler = getLoadedSvelteCompiler();
	const source = tsTranspiler.transformSync(raw);

	return compiler.compileModule(source, {
		dev: true,
		experimental: { async: svelteAsyncEnabled() },
		filename: filePath
	}).js.code;
};

// Compile a .svelte component file — hmr: true, css: 'external'.
const compileSvelteComponent = (
	raw: string,
	filePath: string,
	projectRoot: string,
	enableAsync = false
) => {
	const compiler = getLoadedSvelteCompiler();
	// Streamed {#await} branches take the component's scoped-CSS class.
	const scopeClass = createAwaitScopeClassCapture();
	const compiled = compiler.compile(raw, {
		css: 'external',
		cssHash: scopeClass.cssHash,
		dev: true,
		experimental: {
			async: enableAsync
		},
		filename: filePath,
		generate: 'client',
		hmr: true
	});
	let code = scopeClass.apply(compiled.js.code);

	// If the component has styles, inject them as a virtual CSS
	// import. The handleCssRequest handler serves it as a <style>.
	if (compiled.css?.code) {
		const cssPath = `${filePath}.css`;
		svelteExternalCss.set(cssPath, compiled.css.code);
		// The virtual file has no mtime for srcUrl() to version, so version
		// it by content: a style edit must change the URL, or the browser
		// reuses the old module and the new <style> is never injected.
		const cssUrl = `${SRC_PREFIX}${encodeSrcPath(relative(projectRoot, cssPath))}?v=${Bun.hash(compiled.css.code).toString(BASE_36_RADIX)}`;
		code = `import "${cssUrl}";\n${code}`;
	}

	// ── import.meta.hot → accept registry ──
	const moduleUrl = `${SRC_PREFIX}${encodeSrcPath(relative(projectRoot, filePath))}`;
	code = code.replace(
		/if\s*\(import\.meta\.hot\)\s*\{/,
		`if (typeof window !== "undefined") {\n` +
			`  if (!window.__SVELTE_HMR_ACCEPT__) window.__SVELTE_HMR_ACCEPT__ = {};\n` +
			`  var __hmr_accept = function(cb) { window.__SVELTE_HMR_ACCEPT__[${JSON.stringify(moduleUrl)}] = cb; };`
	);

	return code.replace(/import\.meta\.hot\.accept\(/g, '__hmr_accept(');
};

// A lazy `<Route loader={() => import('./Page.svelte')}>`: register each
// dynamically imported `.svelte` file, as compileSvelte does for the build,
// so the hydration entry can load what the server rendered before it
// hydrates. The specifiers stay relative; rewriteImports resolves them.
const svelteLazyRegistrations = (
	raw: string,
	filePath: string,
	projectRoot: string
) =>
	Array.from(raw.matchAll(/\bimport\s*\(\s*['"](\.[^'"]+\.svelte)['"]\s*\)/g))
		.map((match) => match[1])
		.filter((spec): spec is string => spec !== undefined)
		.filter((spec) => existsSync(resolve(dirname(filePath), spec)))
		.map((spec) =>
			lazyModuleRegistration(
				relative(projectRoot, resolve(dirname(filePath), spec)).replace(
					/\\/g,
					'/'
				),
				spec
			)
		)
		.join('');

// Compile .svelte files to client JS using svelte/compiler.
// Keeps .svelte extensions in imports so the module server handles children.
const transformSvelteFile = async (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const raw = readFileSync(filePath, 'utf-8');

	if (!svelteCompiler) {
		svelteCompiler = await import('svelte/compiler');
	}

	const isModule =
		filePath.endsWith('.svelte.ts') || filePath.endsWith('.svelte.js');
	// The router's pages load when first shown, as in the build
	// (svelte/lowerRoutePages.ts).
	const routed = isModule
		? raw
		: (lowerSvelteRoutePages(raw, svelteCompiler.parse) ?? raw);
	const loweredAwaitSource = isModule
		? { code: raw, transformed: false }
		: lowerSvelteAwaitSlotSyntax(
				lowerSvelteHydrateSyntax(routed, 'client').code,
				filePath
			);
	const loweredSource = isModule
		? loweredAwaitSource
		: lowerSvelteIslandSyntax(loweredAwaitSource.code, 'client');
	const source = isModule
		? loweredSource.code
		: (
				await svelteCompiler.preprocess(
					loweredSource.code,
					createSvelteStylePreprocessor(stylePreprocessors)
				)
			).code;
	const enableAsync =
		svelteAsyncEnabled() ||
		loweredAwaitSource.transformed ||
		loweredSource.transformed;

	const code = isModule
		? compileSvelteModule(source, filePath)
		: compileSvelteComponent(source, filePath, projectRoot, enableAsync) +
			svelteLazyRegistrations(routed, filePath, projectRoot);

	return rewriteImports(code, filePath, projectRoot, rewriter);
};

type VueSFCDescriptor = SFCDescriptor;

type VueSFCCompiledScript = {
	bindings: BindingMetadata;
	content: string;
};

// Compile a Vue SFC template and attach the render function to the script.
const compileVueTemplate = (
	descriptor: VueSFCDescriptor,
	compiledScript: VueSFCCompiledScript,
	filePath: string,
	componentId: string
) => {
	const compiler = getLoadedVueCompiler();
	const scriptContent = compiledScript.content;
	if (!descriptor.template) {
		return `${scriptContent}\nexport default __script__;`;
	}

	const isScoped = descriptor.styles.some((style) => style.scoped);
	const templateResult = compiler.compileTemplate({
		compilerOptions: {
			bindingMetadata: compiledScript.bindings,
			expressionPlugins: ['typescript'],
			isCustomElement: isAbsoluteCustomElement,
			prefixIdentifiers: true
		},
		filename: filePath,
		id: componentId,
		scoped: isScoped,
		source: descriptor.template.content
	});

	let code = `${scriptContent}\n${templateResult.code}`;
	code += '\n__script__.render = render;';
	// __scopeId tells Vue's runtime to apply the scope-id attribute to every
	// element created via `_createElementVNode` during render. SSR sets it on
	// always-rendered nodes server-side, but v-if branches that flip on
	// post-hydration are created client-side — they need __scopeId on the
	// component to inherit the attribute. Without this the scoped CSS rule
	// `.X[data-v-foo]` silently fails to match anything in the v-if branch.
	if (isScoped) {
		code += `\n__script__.__scopeId = "data-v-${componentId}";`;
	}
	code += '\nexport default __script__;';

	return code;
};

// Compile and inject scoped CSS as inline <style> for a Vue SFC.
const compileVueStyles = async (
	descriptor: VueSFCDescriptor,
	filePath: string,
	componentId: string,
	code: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	if (descriptor.styles.length === 0) return code;

	const compiler = getLoadedVueCompiler();
	const cssCode = (
		await Promise.all(
			descriptor.styles.map(
				async (style) =>
					compiler.compileStyle({
						filename: filePath,
						id: `data-v-${componentId}`,
						scoped: Boolean(style.scoped),
						source: inlineCssImports(
							style.lang
								? await compileStyleSource(
										filePath,
										style.content,
										style.lang,
										stylePreprocessors
									)
								: style.content,
							filePath
						),
						trim: true
					}).code
			)
		)
	).join('\n');

	const escaped = cssCode
		.replace(/\\/g, '\\\\')
		.replace(/`/g, '\\`')
		.replace(/\$/g, '\\$');
	const hmrId = JSON.stringify(filePath);
	const cssInjection = [
		`var __style=document.createElement('style');`,
		// Under secureHeaders(), copy the page's nonce so the policy allows it.
		`var __absNonce=(document.querySelector('script[nonce],style[nonce]')||{}).nonce;if(__absNonce)__style.nonce=__absNonce;`,
		`__style.textContent=\`${escaped}\`;`,
		`__style.dataset.hmrId=${hmrId};`,
		`var __prev=document.querySelector('style[data-hmr-id="${filePath}"]');`,
		`if(__prev)__prev.remove();`,
		`document.head.appendChild(__style);`
	].join('');

	return `${cssInjection}\n${code}`;
};

// Compile .vue SFC files to client JS using @vue/compiler-sfc.
/* What each Vue file's served module last contained, and whether the change
 * that produced it touched the script.
 *
 * `rerender()` swaps only the render function and keeps the instance's
 * `setup()` result, which preserves state for a template edit. After a
 * script edit the new template reads bindings that old setup never
 * returned: a newly imported component (`$setup.NewButton`), a new ref or
 * function, all `undefined`, so the update rendered nothing or threw.
 * A script change has to `reload()`, re-running setup.
 *
 * Kept per file content rather than per request, so every client fetching
 * the same version (a second tab, a reload) gets the same instruction. */
type ServedVueVersion = { reload: boolean; script: string; source: string };
const servedVueVersions = new Map<string, ServedVueVersion>();

const vueUpdateNeedsReload = (
	filePath: string,
	source: string,
	script: string
) => {
	const previous = servedVueVersions.get(filePath);
	if (previous?.source === source) return previous.reload;
	const reload = previous !== undefined && previous.script !== script;
	servedVueVersions.set(filePath, { reload, script, source });

	return reload;
};

const transformVueFile = async (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	vueDir?: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const rawSource = readFileSync(filePath, 'utf-8');
	// Apply the same auto-router transform the build-time compiler runs
	// so page modules served via /@src/ have a synthesized `setupApp`
	// when they export `routes`. Without this, the dev-served page lacks
	// the setupApp the bootstrap index calls — vue-router never gets
	// installed on the client and `useRoute()` returns undefined.
	const raw = addAutoRouterSetupApp(rawSource);

	if (!vueCompiler) {
		vueCompiler = await loadVueCompiler();
	}

	const fileName = basename(filePath, '.vue');
	// `data-v-...` scope id format must match the build-time compiler's
	// (compileVue.ts uses toKebab(fileBaseName)). Otherwise the SSR HTML's
	// scope attribute (kebab) won't match the dev-served CSS rule selectors
	// (lowercase), and every scoped <style> rule silently fails to apply
	// post-hydration.
	const componentId = toKebab(fileName);
	const { descriptor } = vueCompiler.parse(raw, { filename: filePath });
	const reloadOnUpdate = vueUpdateNeedsReload(
		filePath,
		raw,
		`${descriptor.script?.content ?? ''}\u0000${descriptor.scriptSetup?.content ?? ''}`
	);

	// Template-only components (no `<script>` or `<script setup>`) are
	// valid Vue SFCs. compileScript throws on them, so synthesize a
	// minimal component object when there's no script block — the same
	// fallback the build-time compiler uses (compileVue.ts).
	const hasScript = descriptor.script || descriptor.scriptSetup;
	const compiledScript = hasScript
		? vueCompiler.compileScript(descriptor, {
				fs: {
					fileExists: isFile,
					realpath: realpathSync,
					readFile: (file) =>
						isFile(file) ? readFileSync(file, 'utf-8') : undefined
				},
				// Bind the component to `__script__` instead of emitting
				// `export default`: a plain `<script>` with no default
				// export (a defineRoutes SPA shell) still gets a component
				// object, and compileScript handles every default-export
				// form (`export { x as default }` included).
				genDefaultAs: '__script__',
				id: componentId,
				inlineTemplate: false
			})
		: { bindings: {}, content: 'const __script__ = {};' };
	const compiledSfcScript: VueSFCCompiledScript = {
		bindings: compiledScript.bindings ?? {},
		content: compiledScript.content
	};

	let code = compileVueTemplate(
		descriptor,
		compiledSfcScript,
		filePath,
		componentId
	);
	code = await compileVueStyles(
		descriptor,
		filePath,
		componentId,
		code,
		stylePreprocessors
	);

	// Vue's compileScript strips user TypeScript but the generated
	// wrapper code still has `: any` annotations (e.g. __props: any,
	// _ctx: any). Run through the TS transpiler to strip those.
	code = tsTranspiler.transformSync(code);

	// Inject Vue HMR: rerender() keeps state for a template or style edit;
	// a script edit reloads (servedVueVersions above says why).
	code = injectVueHmr(
		code,
		filePath,
		projectRoot,
		vueDir,
		reloadOnUpdate,
		'scriptSetupAst' in compiledScript
			? JSON.stringify(vueUiRefs(compiledScript))
			: '{}'
	);

	return rewriteImports(code, filePath, projectRoot, rewriter);
};

// Inject Vue HMR runtime registration and rerender call.
const injectVueHmr = (
	code: string,
	filePath: string,
	projectRoot: string,
	vueDir: string | undefined,
	reloadOnUpdate: boolean,
	uiFields: string
) => {
	const hmrBase = vueDir ? resolve(vueDir) : projectRoot;
	const hmrId = relative(hmrBase, filePath)
		.replace(/\\/g, '/')
		.replace(/\.vue$/, '');
	let result = code.replace(/export\s+default\s+/, 'var __hmr_comp__ = ');
	result += [
		'',
		`__hmr_comp__.__hmrId = ${JSON.stringify(hmrId)}; __hmr_comp__.__absoluteUi = ${uiFields};`,
		`if (typeof __VUE_HMR_RUNTIME__ !== "undefined") {`,
		`  __VUE_HMR_RUNTIME__.createRecord(${JSON.stringify(hmrId)}, __hmr_comp__);`,
		reloadOnUpdate
			? `  window.dispatchEvent(new CustomEvent("absolute:vue-reload",{detail:${JSON.stringify(hmrId)}}));
  __VUE_HMR_RUNTIME__.reload(${JSON.stringify(hmrId)}, __hmr_comp__);`
			: `  __VUE_HMR_RUNTIME__.rerender(${JSON.stringify(hmrId)}, __hmr_comp__.render);`,
		`}`,
		'export default __hmr_comp__;'
	].join('\n');

	return result;
};

// Resolve .svelte module files that may exist as .svelte.ts or .svelte.js
const resolveSvelteModulePath = (path: string) => {
	if (existsSync(path)) return path;
	if (existsSync(`${path}.ts`)) return `${path}.ts`;
	if (existsSync(`${path}.js`)) return `${path}.js`;

	return path;
};

// Shared response builder for transformed modules
const jsResponse = (body: string) => {
	const etag = `"${Bun.hash(body).toString(BASE_36_RADIX)}"`;

	return new Response(body, {
		headers: {
			'Cache-Control': 'no-cache',
			'Content-Type': 'application/javascript',
			ETag: etag
		}
	});
};

const handleCssRequest = (filePath: string) => {
	const raw = readFileSync(filePath, 'utf-8');
	const escaped = raw
		.replace(/\\/g, '\\\\')
		.replace(/`/g, '\\`')
		.replace(/\$/g, '\\$');

	return [
		`const id = ${JSON.stringify(filePath)};`,
		`const existing = Array.from(document.querySelectorAll('style[data-hmr-id]')).find(el => el.dataset.hmrId === id);`,
		`const style = existing || document.createElement('style');`,
		`var __absNonce=(document.querySelector('script[nonce],style[nonce]')||{}).nonce;if(__absNonce&&!existing)style.nonce=__absNonce;`,
		`style.textContent = \`${escaped}\`;`,
		`style.dataset.hmrId = id;`,
		`style.dataset.hmrSrc = import.meta.url;`,
		`if (!existing) document.head.appendChild(style);`
	].join('\n');
};

// Generate HMR bootstrap wrapper for Svelte.
// Uses dynamic import() with a cache-busting timestamp so the
// browser fetches the freshly compiled component every time.
const generateSvelteHmrBootstrap = (
	moduleUrl: string,
	vendorPaths: Record<string, string>,
	timestamp: string
) => {
	const sveltePath = vendorPaths['svelte'] || '/svelte/vendor/svelte.js';

	return [
		`import { mount, unmount } from "${sveltePath}";`,
		`const { default: Component } = await import("${moduleUrl}?t=${timestamp}");`,
		``,
		`var initialProps = window.__INITIAL_PROPS__ || {};`,
		``,
		`if (typeof window.__SVELTE_UNMOUNT__ === "function") {`,
		`  try { window.__SVELTE_UNMOUNT__(); } catch (err) { /* ignore */ }`,
		`}`,
		``,
		`var target = document.getElementById("__absolute_svelte_root__") || document.body;`,
		`var component = mount(Component, { target, props: initialProps });`,
		`window.__SVELTE_COMPONENT__ = component;`,
		`window.__SVELTE_UNMOUNT__ = function() { unmount(component); };`
	].join('\n');
};

// Generate HMR bootstrap wrapper for Vue.
// Same approach as Svelte — full remount via vendor Vue's createApp.
const generateVueHmrBootstrap = (
	moduleUrl: string,
	vendorPaths: Record<string, string>,
	timestamp: string
) => {
	const vuePath = vendorPaths['vue'] || '/vue/vendor/vue.js';

	return [
		`import { createApp } from "${vuePath}";`,
		`const { default: Component } = await import("${moduleUrl}?t=${timestamp}");`,
		``,
		`// Extract count from DOM before unmount (works across Vue instances)`,
		`var countBtn = document.querySelector("button");`,
		`var countMatch = countBtn && countBtn.textContent && countBtn.textContent.match(/(\\d+)/);`,
		`var domCount = countMatch ? parseInt(countMatch[1], 10) : null;`,
		``,
		`var preservedState = window.__HMR_PRESERVED_STATE__ || {};`,
		`if (domCount !== null && preservedState.initialCount === undefined) {`,
		`  preservedState.initialCount = domCount;`,
		`}`,
		`var initialProps = window.__INITIAL_PROPS__ || {};`,
		`var mergedProps = Object.assign({}, initialProps, preservedState);`,
		``,
		`// Update __INITIAL_PROPS__ so subsequent HMR cycles start with current state`,
		`if (domCount !== null) window.__INITIAL_PROPS__ = Object.assign({}, initialProps, { initialCount: domCount });`,
		``,
		`var root = document.getElementById("root");`,
		`var savedHTML = root ? root.innerHTML : "";`,
		`if (window.__VUE_APP__) {`,
		`  window.__VUE_APP__.unmount();`,
		`  window.__VUE_APP__ = null;`,
		`}`,
		`if (root) root.innerHTML = savedHTML;`,
		``,
		`var app = createApp(Component, mergedProps);`,
		`app.mount(root);`,
		`window.__VUE_APP__ = app;`,
		`window.__HMR_PRESERVED_STATE__ = undefined;`
	].join('\n');
};

// Generate a stub module for a server-only package so browser imports resolve.
const handleStubRequest = async (pathname: string) => {
	const [encodedSpecifier = '', encodedNames] = pathname
		.slice('/@stub/'.length)
		.split('/');
	const specifier = decodeURIComponent(encodedSpecifier);
	const requested =
		encodedNames === undefined
			? []
			: decodeURIComponent(encodedNames)
					.split(',')
					.filter((name) => name.length > 0);
	const stubCode = await buildStubCode(specifier, requested);

	return new Response(stubCode, {
		headers: {
			'Cache-Control': 'no-cache',
			'Content-Type': 'application/javascript'
		}
	});
};

/* Bun's TypeScript transpiler emits `import { __legacyDecorateClassTS,
 * __legacyMetadataTS } from "bun:wrap"` for files using legacy
 * decorators (Angular's `@Component`, `@Injectable`, etc.). At bundle
 * time `Bun.build` inlines the helpers, but the dev moduleServer path
 * serves transpiled output raw — so the import leaks through as
 * `/@src/bun:wrap` and the browser sees an empty MIME response.
 * Serve TS's standard runtime helpers as a virtual ESM module. */
const BUN_WRAP_MODULE = `
export function __legacyDecorateClassTS(decorators, target, key, desc) {
	var c = arguments.length;
	var r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc;
	var d;
	if (typeof Reflect === "object" && typeof Reflect.decorate === "function") {
		r = Reflect.decorate(decorators, target, key, desc);
	} else {
		for (var i = decorators.length - 1; i >= 0; i--) {
			if (d = decorators[i]) {
				r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
			}
		}
	}
	if (c > 3 && r) Object.defineProperty(target, key, r);
	return r;
}
export function __legacyMetadataTS(k, v) {
	if (typeof Reflect === "object" && typeof Reflect.metadata === "function") {
		return Reflect.metadata(k, v);
	}
}
export function __legacyDecorateParamTS(paramIndex, decorator) {
	return function (target, key) { decorator(target, key, paramIndex); };
}
`.trim();

const handleBunWrapRequest = () =>
	new Response(BUN_WRAP_MODULE, {
		headers: {
			'Cache-Control': 'no-cache',
			'Content-Type': 'application/javascript'
		}
	});

// Introspect a module's exports and generate noop stubs for each.
/* A stub must export every name the importer asked for, even when the real
 * module cannot be introspected here — a client-only runtime throws on a
 * server-side `import()`, and the old fallback of `export default {}` left the
 * browser to fail the whole module with "does not provide an export named
 * ...". That kills the bundle, so nothing hydrates and every click on the page
 * silently does nothing. The union matters in both directions: a module that
 * loads may still be missing a name the importer wants. */
const buildStubCode = async (
	specifier: string,
	requested: readonly string[] = []
) => {
	const discovered = await importFromProject(specifier).then(
		(mod) =>
			Object.keys(mod).filter(
				(key) => key !== 'default' && key !== '__esModule'
			),
		() => []
	);
	const names = [...new Set([...discovered, ...requested])];
	if (names.length === 0) return 'export default {};\n';

	const noops = names
		.map((name) => `export const ${name} = () => {};`)
		.join('\n');

	return `${noops}\nexport default {};\n`;
};

// Handle HMR bootstrap wrappers for non-React frameworks.
const handleHmrBootstrap = (
	pathname: string,
	vendorPaths: Record<string, string>
) => {
	const rest = pathname.slice('/@hmr/'.length);
	const slashIdx = rest.indexOf('/');
	if (slashIdx === UNFOUND_INDEX) return undefined;

	const framework = rest.slice(0, slashIdx);
	const componentRelPath = rest.slice(slashIdx + 1);
	const url = `${SRC_PREFIX}${componentRelPath}`;
	const timestamp = String(Date.now());

	const generators: Record<string, typeof generateSvelteHmrBootstrap> = {
		svelte: generateSvelteHmrBootstrap,
		vue: generateVueHmrBootstrap
	};
	const generate = generators[framework];
	if (!generate) return undefined;

	return jsResponse(generate(url, vendorPaths, timestamp));
};

// Serve a virtual Svelte CSS module (css:'external' output).
const handleVirtualSvelteCss = (cssCheckPath: string) => {
	const virtualCss = svelteExternalCss.get(cssCheckPath);
	if (!virtualCss) return undefined;

	const escaped = virtualCss
		.replace(/\\/g, '\\\\')
		.replace(/`/g, '\\`')
		.replace(/\$/g, '\\$');

	return jsResponse(
		`var s=document.createElement('style');` +
			`var __absNonce=(document.querySelector('script[nonce],style[nonce]')||{}).nonce;if(__absNonce)s.nonce=__absNonce;` +
			`s.textContent=\`${escaped}\`;` +
			`s.dataset.svelteHmr=${JSON.stringify(cssCheckPath)};` +
			`var p=document.querySelector('style[data-svelte-hmr="${cssCheckPath}"]');` +
			`if(p)p.remove();` +
			`document.head.appendChild(s);`
	);
};

// Resolve a /@src/ path to an absolute file path and extension,
// probing known extensions if the path has none.
const resolveSourcePath = (relPath: string, projectRoot: string) => {
	const filePath = resolve(projectRoot, decodeSrcPath(relPath));
	const ext = extname(filePath);

	if (ext === '.svelte')
		return { ext, filePath: resolveSvelteModulePath(filePath) };
	if (ext) return { ext, filePath };

	// No extension — probe known extensions
	const found = MODULE_EXTENSIONS.find((candidate) =>
		existsSync(filePath + candidate)
	);
	if (!found) return { ext, filePath };

	const resolved = filePath + found;
	if (found === '.svelte')
		return { ext: found, filePath: resolveSvelteModulePath(resolved) };

	return { ext: found, filePath: resolved };
};

// Transform and cache a source file, returning a JS Response.
const transformAndCache = async (
	filePath: string,
	ext: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	vueDir?: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	if (ext === '.css') return jsResponse(handleCssRequest(filePath));

	// JSON imports become ES modules with the parsed value as the
	// default export. Without this, the dev module server falls
	// through to the JS-transform path and chokes on the `{ ... }`
	// syntax. Bun handles `import x from './x.json'` natively at
	// runtime, but the dev pipeline serves modules over HTTP and
	// needs to ship valid JS to the browser.
	//
	// For paths under `.absolutejs/generated/angular/`, the angular
	// compile pipeline doesn't copy `.json` files to the generated
	// tree (it only writes `.js` outputs from `.ts` sources), so the
	// resolved generated path won't exist on disk. Fall back to the
	// matching source path under the user's `angularDirectory` so
	// the import resolves regardless.
	if (ext === '.json') {
		try {
			const { readFile, stat } = await import('node:fs/promises');
			const fileExists = async (p: string) => {
				try {
					await stat(p);

					return true;
				} catch {
					return false;
				}
			};
			let sourcePath = filePath;
			if (!(await fileExists(sourcePath))) {
				const { getFrameworkGeneratedDir } =
					await import('../utils/generatedDir');
				const generatedAngularRoot = getFrameworkGeneratedDir(
					'angular'
				).replace(/\\/g, '/');
				const normalized = filePath.replace(/\\/g, '/');
				if (
					normalized.startsWith(`${generatedAngularRoot}/`) ||
					normalized.startsWith(generatedAngularRoot)
				) {
					const tail = normalized.slice(
						generatedAngularRoot.length + 1
					);
					// Source files OUTSIDE the angular root land in
					// the generated tree as the original absolute
					// path appended to the generated root, so a
					// leading `/`-prefixed tail IS already the source
					// path.
					const absoluteCandidate = `/${tail.replace(/^\/+/, '')}`;
					// Source files INSIDE the angular root (most
					// common — `angular/data/labels.json`) land as
					// just the relative-from-angular-root path. To
					// map back we'd need the user's `angularDir` —
					// approximate by trying every framework dir on
					// the resolved paths.
					const candidates = [
						absoluteCandidate,
						resolve(projectRoot, tail)
					];
					try {
						const { loadConfig } =
							await import('../utils/loadConfig');
						const cfg = await loadConfig();
						const angularDir =
							cfg.angularDirectory &&
							resolve(projectRoot, cfg.angularDirectory);
						if (angularDir)
							candidates.push(resolve(angularDir, tail));
					} catch {
						/* fall back to the candidates we already have */
					}
					for (const candidate of candidates) {
						if (await fileExists(candidate)) {
							sourcePath = candidate;
							break;
						}
					}
				}
			}
			const text = await readFile(sourcePath, 'utf-8');
			// Validate so a syntax error in the JSON surfaces as a
			// useful 500 rather than silent garbage in the browser.
			JSON.parse(text);

			return jsResponse(`export default ${text};`);
		} catch (err) {
			return new Response(
				`console.error('[ModuleServer] JSON load error in ${filePath}:', ${JSON.stringify(String(err))});`,
				{
					headers: { 'Content-Type': 'application/javascript' },
					status: 500
				}
			);
		}
	}

	const isSvelte =
		ext === '.svelte' ||
		filePath.endsWith('.svelte.ts') ||
		filePath.endsWith('.svelte.js');

	const cached = getTransformed(filePath);
	if (cached) return jsResponse(cached);

	if (isSvelte)
		return transformAndCacheSvelte(
			filePath,
			projectRoot,
			rewriter,
			stylePreprocessors
		);
	if (ext === '.vue')
		return transformAndCacheVue(
			filePath,
			projectRoot,
			rewriter,
			vueDir,
			stylePreprocessors
		);
	if (!TRANSPILABLE.has(ext)) return undefined;

	const stat = statSync(filePath);
	const resolvedVueDir = vueDir ? resolve(vueDir) : undefined;
	let content = REACT_EXTENSIONS.has(ext)
		? transformReactFile(filePath, projectRoot, rewriter)
		: transformPlainFile(filePath, projectRoot, rewriter, resolvedVueDir);

	// Angular-decorated `*.js` files (under
	// `.absolutejs/generated/angular`) need the per-class HMR
	// listener block + Tier 1a `__abs_deps` registry appended. The
	// bundle path used to do this via `createAngularHmrInjectionPlugin`
	// at `Bun.build` time. With the moduleServer-only dev pipeline
	// (no `Bun.build` for Angular pages), we apply the same transform
	// per-file as part of normal module serving. We accept any `.js`
	// under the generated angular root rather than a specific
	// `.component.js` suffix because services (`.service.js`),
	// directives (`.directive.js`), and pipes (`.pipe.js`) all need
	// the same listener block to receive HMR updates. The shared
	// `applyAngularHmrInjection` returns the source unchanged when
	// no Angular-decorated class is detected, so non-decorated
	// helper modules pass through untouched.
	const isAngularGeneratedJs =
		ext === '.js' &&
		filePath
			.replace(/\\/g, '/')
			.includes('/.absolutejs/generated/angular/');
	if (isAngularGeneratedJs) {
		const userAngularRoot = await getAngularUserRoot(projectRoot);
		if (userAngularRoot) {
			const { applyAngularHmrInjection } =
				await import('./angular/hmrInjectionPlugin');
			const { getFrameworkGeneratedDir } =
				await import('../utils/generatedDir');
			const generatedAngularRoot = getFrameworkGeneratedDir('angular');
			const transformed = applyAngularHmrInjection(content, filePath, {
				generatedAngularRoot,
				projectRoot,
				userAngularRoot
			});
			if (transformed !== undefined) {
				// The HMR injection emits literal `import('@angular/core')`
				// (and similar bare specifiers) inside `__ng_hmr_load` /
				// `__ng_hmr_remount`. Browsers can't resolve bare specs, so
				// re-run the vendor rewrite on the appended block. Already-
				// rewritten `/@src/...` URLs don't match the bare-specifier
				// regex, so this pass is idempotent on the original code.
				content = rewriter
					? rewriteImports(
							transformed,
							filePath,
							projectRoot,
							rewriter
						)
					: transformed;
			}
		}
	}

	setTransformed(
		filePath,
		content,
		stat.mtimeMs,
		extractImportedFiles(content, projectRoot)
	);

	return jsResponse(content);
};

/* Resolve the user's Angular source dir from the resolved paths. The
 * dev's `frameworkDirs.angular` carries this through `moduleServer`'s
 * config, but the existing `transformAndCache` signature doesn't take
 * that context — go through a module-level cached lookup so we don't
 * thread the parameter through every call site. */
let cachedAngularUserRoot: string | null | undefined;
const getAngularUserRoot = async (_projectRoot: string) => {
	if (cachedAngularUserRoot !== undefined) return cachedAngularUserRoot;
	cachedAngularUserRoot = configuredAngularUserRoot ?? null;

	return cachedAngularUserRoot;
};
let configuredAngularUserRoot: string | undefined;

const transformAndCacheSvelte = async (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const stat = statSync(filePath);
	const content = await transformSvelteFile(
		filePath,
		projectRoot,
		rewriter,
		stylePreprocessors
	);
	setTransformed(
		filePath,
		content,
		stat.mtimeMs,
		extractImportedFiles(content, projectRoot)
	);

	return jsResponse(content);
};

const transformAndCacheVue = async (
	filePath: string,
	projectRoot: string,
	rewriter: ReturnType<typeof buildImportRewriter>,
	vueDir?: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const stat = statSync(filePath);
	const content = await transformVueFile(
		filePath,
		projectRoot,
		rewriter,
		vueDir,
		stylePreprocessors
	);
	setTransformed(
		filePath,
		content,
		stat.mtimeMs,
		extractImportedFiles(content, projectRoot)
	);

	return jsResponse(content);
};

export type ModuleServerHandler = (
	pathname: string
) => Promise<Response | undefined> | Response | undefined;

export type TransformError = {
	column?: number;
	line?: number;
	lineText?: string;
	message: string;
};

// The last transform failure per source file. The HMR pipeline reads it so a
// syntax error is reported as one, instead of telling the browser to import a
// module that answers 500 (which the client can only answer with a reload).
// On globalThis for the same reason as the handler (see setGlobalModuleServer).
const transformErrors =
	globalThis.__absoluteTransformErrors ?? new Map<string, TransformError>();
globalThis.__absoluteTransformErrors = transformErrors;

const readPosition = (value: unknown) => {
	if (!value || typeof value !== 'object') return undefined;
	const position: unknown = Reflect.get(value, 'position');
	if (!position || typeof position !== 'object') return undefined;
	const line: unknown = Reflect.get(position, 'line');
	const column: unknown = Reflect.get(position, 'column');
	const lineText: unknown = Reflect.get(position, 'lineText');

	return {
		column: typeof column === 'number' ? column : undefined,
		line: typeof line === 'number' ? line : undefined,
		lineText: typeof lineText === 'string' ? lineText : undefined
	};
};

/* Bun.Transpiler throws an AggregateError("Parse error") whose `errors` are
 * BuildMessages carrying the real message and position. */
const describeTransformError = (err: unknown): TransformError => {
	const [first]: unknown[] =
		err instanceof AggregateError && Array.isArray(err.errors)
			? err.errors
			: [err];
	const source = first ?? err;
	const ownMessage: unknown =
		source && typeof source === 'object'
			? Reflect.get(source, 'message')
			: undefined;
	const message =
		typeof ownMessage === 'string' ? ownMessage : String(source);

	return { message, ...readPosition(first) };
};

export const getTransformError = (filePath: string) =>
	transformErrors.get(resolve(filePath));

// Build a transform-error response for the browser console.
const transformErrorResponse = (err: unknown) => {
	const errMsg = err instanceof Error ? err.message : String(err);

	return new Response(
		`console.error('[ModuleServer] Transform error:', ${JSON.stringify(errMsg)});`,
		{
			headers: { 'Content-Type': 'application/javascript' },
			status: 500
		}
	);
};

export const createModuleServer = (config: ModuleServerConfig) => {
	const { projectRoot, vendorPaths, frameworkDirs, stylePreprocessors } =
		config;
	const rewriter = buildImportRewriter(vendorPaths);
	svgComponentDirectories = { ...frameworkDirs };
	if (frameworkDirs?.angular) {
		configuredAngularUserRoot = frameworkDirs.angular;
		cachedAngularUserRoot = undefined;
	}

	return async (pathname: string) => {
		if (pathname.startsWith(CLIENT_MODULE_PREFIX))
			return jsResponse(clientModuleBootstrap(pathname));
		if (pathname.startsWith('/@stub/')) return handleStubRequest(pathname);
		if (pathname.startsWith('/@hmr/'))
			return handleHmrBootstrap(pathname, vendorPaths);
		const svgComponent = SVG_FRAMEWORK_PATH.exec(pathname);
		const [, svgFramework, svgSource] = svgComponent ?? [];
		if (
			(svgFramework === 'angular' ||
				svgFramework === 'react' ||
				svgFramework === 'svelte' ||
				svgFramework === 'vue') &&
			svgSource !== undefined
		) {
			const svgPath = resolve(projectRoot, decodeSrcPath(svgSource));

			return jsResponse(
				rewriteImports(
					await svgComponentModule(svgPath, svgFramework, false),
					svgPath,
					projectRoot,
					rewriter
				)
			);
		}
		if (!pathname.startsWith(SRC_PREFIX)) return undefined;

		const relPath = pathname.slice(SRC_PREFIX.length);
		if (relPath === 'bun:wrap' || relPath.startsWith('bun:wrap?'))
			return handleBunWrapRequest();

		const virtualCssResponse = handleVirtualSvelteCss(
			resolve(projectRoot, decodeSrcPath(relPath))
		);
		if (virtualCssResponse) return virtualCssResponse;

		const { filePath, ext } = resolveSourcePath(relPath, projectRoot);

		// An imported image, font or media file: its URL, as the build gives
		// it (build/assetUrlPlugin.ts).
		if (ASSET_URL_FILTER.test(filePath) && existsSync(filePath))
			return jsResponse(
				assetUrlModule(
					emitAsset(
						filePath,
						resolve(process.env.ABSOLUTE_BUILD_DIR ?? 'build')
					)
				)
			);

		// An `.mdx` file: the component it is for its framework
		// (build/mdxModule.ts), its imports served like any module's.
		if (ext === '.mdx' && existsSync(filePath))
			try {
				const { contents } = await mdxModule(
					filePath,
					mdxFrameworkOf(filePath, filePath, svgComponentDirectories),
					false
				);
				transformErrors.delete(resolve(filePath));

				return jsResponse(
					rewriteImports(contents, filePath, projectRoot, rewriter)
				);
			} catch (err) {
				transformErrors.set(
					resolve(filePath),
					describeTransformError(err)
				);

				return transformErrorResponse(err);
			}

		// A stylesheet whose file was deleted: gone, not a transform error.
		// The page still holds the `<style>` a JS import of it injected, and
		// the HMR client refreshes those on every style update; a 404 tells
		// it to drop that one rather than fail every update after it.
		if (isStylePath(filePath) && !existsSync(filePath))
			return new Response('Not found', {
				headers: { 'Cache-Control': 'no-store' },
				status: HTTP_STATUS_NOT_FOUND
			});

		try {
			const response = await transformAndCache(
				filePath,
				ext,
				projectRoot,
				rewriter,
				frameworkDirs?.vue,
				stylePreprocessors
			);
			transformErrors.delete(resolve(filePath));

			return response;
		} catch (err) {
			transformErrors.set(resolve(filePath), describeTransformError(err));

			return transformErrorResponse(err);
		}
	};
};

// Extract absolute file paths from /@src/ imports in transformed code.
// Used to build the runtime module graph for chain invalidation.
const SRC_IMPORT_RE = /\/@src\/([^"'?\s]+)/g;
const extractImportedFiles = (content: string, projectRoot: string) => {
	const files: string[] = [];
	let match;
	SRC_IMPORT_RE.lastIndex = 0;
	while ((match = SRC_IMPORT_RE.exec(content)) !== null) {
		if (match[1]) files.push(resolve(projectRoot, decodeSrcPath(match[1])));
	}

	return files;
};

export const SRC_URL_PREFIX = SRC_PREFIX;

export const invalidateModule = (filePath: string) => {
	// invalidate() cascades up the import chain — clearing transform
	// caches for all transitive importers so they get re-transpiled
	// with fresh ?v= params. Also clear mtime caches for the changed
	// file so srcUrl() re-reads its mtime from disk.
	const resolved = resolve(filePath);
	transformErrors.delete(resolved);
	invalidate(filePath);
	if (resolved !== filePath) invalidate(resolved);
	mtimeCache.delete(filePath);
	mtimeCache.delete(resolved);
	// Note: we only clear mtime for the changed file. Importers'
	// mtimes haven't changed — their transform caches are cleared
	// by invalidate() so they get re-transpiled with new ?v= for
	// the changed file's updated mtime.
};

/* The handler lives on globalThis, not in module state: a `bun --hot` reload
 * that fails part-way (a syntax error in a module the server imports) leaves
 * later dynamic imports of this file resolving to a fresh instance that
 * `prepare()` never configured. With the handler in module state, every
 * warmCache from that point on was a silent no-op. */
export const setGlobalModuleServer = (handler: ModuleServerHandler | null) => {
	globalThis.__absoluteModuleServer = handler ?? undefined;
};

// Pre-transpile a /@src/ URL and cache the result so the browser
// fetch is instant. Called before sending the WebSocket HMR message.
export const warmCache = async (pathname: string) => {
	if (!pathname.startsWith(SRC_PREFIX)) return;
	const handler = globalThis.__absoluteModuleServer;
	if (!handler) return;
	// Trigger the handler — the result is cached by setTransformed
	await handler(pathname);
};

/* ---------------------------------------------------------------------
 * On-demand page builds — the page-level analogue of `warmCache`.
 *
 * The lazy dev boot builds everything except page entries. `warmPage`
 * maps a manifest key (`PortalIndex`, `Portal`, `PortalCSS`, …) or a page
 * source path to its page and bundles it through the same incremental
 * `triggerRebuild` path a watcher edit takes, so the manifest merge,
 * asset-store population, chunk handling and SPA side manifests all
 * happen exactly once and exactly as they do mid-session. Concurrent
 * requests for one page share a build; different pages queue on the
 * rebuild lock. State lives on `globalThis.__hmrDevResult.hmrState.lazyPages`
 * so it survives `bun --hot` re-evaluation of this module.
 * ------------------------------------------------------------------- */

const REBUILD_IDLE_POLL_MS = 10;

const getDevResult = () => globalThis.__hmrDevResult;

const resolveDevPageEntry = (keyOrPath: string) => {
	const cached = getDevResult();
	const lazy = cached?.hmrState.lazyPages;
	if (!cached || !lazy) return undefined;

	return resolveLazyPageEntry(
		lazy.registry,
		keyOrPath,
		createPageProbe(cached.hmrState.config)
	);
};

/** The ambient warmer `asset()` and the page handlers reach through
 *  `src/core/requestContext.ts`. */
export const createDevPageWarmer = () => {
	const warmer: DevPageWarmer = {
		describe: (key) => {
			const cached = getDevResult();
			const entry = resolveDevPageEntry(key);
			if (!cached || !entry) return undefined;

			return {
				built: isPageBuilt(entry, cached.manifest),
				name: entry.name
			};
		},
		lastError: () => getDevResult()?.hmrState.lazyPages?.lastError,
		lookup: (key) => getDevResult()?.manifest[key],
		warm: (key) => warmPage(key)
	};

	return warmer;
};

/** Build one page now. Runs under the rebuild lock; resolves `true` once
 *  the page's manifest entries exist. Wired into the per-page dedupe by
 *  `devBuild` (`createOnDemandPageBuilder(runOnDemandPageBuild)`). */
export const runOnDemandPageBuild = async (entry: DevPageEntry) => {
	const cached = getDevResult();
	const state = cached?.hmrState;
	const lazy = state?.lazyPages;
	if (!cached || !state || !lazy) return false;

	const startedAt = performance.now();
	// From now on every full rebuild (server entry reload, cold-start
	// recovery) re-emits this page too — the set is shared by identity
	// with `config.options.deferPageEntries.except`.
	lazy.warmed.add(entry.source);
	lazy.lastError = undefined;

	const { triggerRebuild } = await import('./rebuildTrigger');
	// `triggerRebuild` flips `isRebuilding` synchronously, so the idle
	// check and the call must sit in one continuation with no `await`
	// between them — otherwise two waiters could both proceed and one
	// would be dropped by the re-entry guard.
	const triggerWhenIdle = async (): Promise<unknown> => {
		if (state.isRebuilding) {
			await Bun.sleep(REBUILD_IDLE_POLL_MS);

			return triggerWhenIdle();
		}

		return triggerRebuild(
			state,
			state.config,
			lazy.onRebuildComplete,
			[entry.source],
			{ onDemandPage: entry }
		);
	};
	await triggerWhenIdle();

	const built = isPageBuilt(entry, cached.manifest);
	const durationMs = performance.now() - startedAt;
	lazy.buildCount += 1;
	if (!built) {
		const reason = lazy.lastError ? `: ${lazy.lastError}` : '';
		logWarn(`on-demand build of ${entry.name} produced no bundle${reason}`);

		return false;
	}

	// Same first-load contract as an eager boot: serve the hydration index
	// through the module server (`/@src/…/_src_indexes/<Page>`) so the page
	// loads on the same module graph HMR patches later.
	const { patchManifestIndexes } = await import('../core/prepare');
	patchManifestIndexes(
		cached.manifest,
		resolve(state.resolvedPaths.buildDir, '_src_indexes'),
		SRC_PREFIX
	);
	logPageBuild(entry.source, entry.framework, Math.round(durationMs));
	// `ABSOLUTE_DEV_PROFILE=1`: one timing block per on-demand page build.
	logStartupTimingBlock('AbsoluteJS on-demand page build', [
		{ durationMs, label: entry.name }
	]);

	return true;
};

/** Build the page a manifest key or page source path belongs to, unless
 *  it is already in the manifest. `unknown` means the key is not a
 *  deferred page (eager mode, production, or a key that maps to nothing). */
export const warmPage = async (keyOrPath: string) => {
	const cached = getDevResult();
	const state = cached?.hmrState;
	const lazy = state?.lazyPages;
	if (!cached || !state || !lazy || state.initialBuildFailed) {
		return 'unknown';
	}
	const entry = resolveDevPageEntry(keyOrPath);
	if (!entry) return 'unknown';
	if (
		!lazy.builder.isInFlight(entry.source) &&
		isPageBuilt(entry, cached.manifest)
	) {
		return 'ready';
	}

	return (await lazy.builder.warm(entry)) ? 'built' : 'failed';
};
