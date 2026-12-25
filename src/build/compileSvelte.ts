import { svelteAsyncEnabled } from './svelteCompileSettings';
import { mdxSource } from './mdx';
import { BASE_36_RADIX } from '../constants';
import { lowerSvelteRoutePages } from '../svelte/lowerRoutePages';
import { existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { withNavigationAutoEnable } from './navigationAutoEnable';
import {
	dirname,
	isAbsolute,
	join,
	basename,
	extname,
	resolve,
	relative,
	sep
} from 'node:path';
import { env } from 'node:process';
import { write, file, Transpiler } from 'bun';
import { resolvePackageImport } from './resolvePackageImport';
import { fileRouteFor } from './fileRoutes';
import { withLayoutIslandPersist } from './layoutIslandPersist';
import { wrapSvelteRouteLayouts } from './svelteRouteLayouts';

/* The specifier the page uses to import a layout: a relative path from the
 * page's own folder, so the import resolves exactly like one the author
 * wrote. compileSvelte's child discovery then rewrites it to the compiled
 * layout, the same as any other local component. */
const layoutSpecifier = (pageSource: string, layoutSource: string) => {
	const specifier = relative(dirname(pageSource), layoutSource).replace(
		/\\/g,
		'/'
	);

	return specifier.startsWith('.') ? specifier : `./${specifier}`;
};
import { getFrameworkGeneratedDir } from '../utils/generatedDir';
import { buildIslandMetadataExports } from '../islands/sourceMetadata';
import { createSvelteStylePreprocessor } from './stylePreprocessor';
import { lowerSvelteHydrateSyntax } from '../svelte/lowerHydrateSyntax';
import { lowerSvelteIslandSyntax } from '../svelte/lowerIslandSyntax';
import {
	createAwaitScopeClassCapture,
	lowerSvelteAwaitSlotSyntax
} from '../svelte/lowerAwaitSlotSyntax';
import { SVELTE_PAGE_ROOT_ID } from '../svelte/renderToReadableStream';
import type { StylePreprocessorConfig } from '../../types/build';
import { inlineSourceMapComment } from './inlineSourceMapComment';
import {
	LAZY_SOURCE_EXPORT,
	lazyModuleRegistration
} from '../svelte/router/lazyModule';
/* Svelte names the component's file in its map by basename
 * (`sources: ['Boom.svelte']`), which only resolves next to the original
 * file. The map is inlined into an intermediate under .absolutejs/generated
 * and then chained into a bundle in the build directory, so a bare name
 * resolved to `build/svelte/pages/Boom.svelte` in stack traces. Anchor each
 * relative source to the original file's directory. */
const withResolvedSources = (map: unknown, sourceFile: string) => {
	if (typeof map !== 'object' || map === null || !('sources' in map))
		return map;
	const { sources } = map;
	if (!Array.isArray(sources)) return map;

	return {
		...map,
		sources: sources.map((source: unknown) =>
			typeof source === 'string' && !isAbsolute(source)
				? resolve(dirname(sourceFile), source)
				: source
		)
	};
};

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

type Built = {
	ssr: string;
	client: string;
	/** `.svelte.ts`/`.svelte.js` runes module (compileModule output) — has no
	 *  component default export, so it must never get a hydration index. */
	isModule: boolean;
	/** External-CSS stylesheet the client module imports, if any. */
	css?: string;
};
type Cache = Map<string, Built>;

// Persistent cache across HMR cycles — avoids recompiling unchanged Svelte
// components. Islands compile with external CSS into their own tree, so
// they keep their own caches: a component used both by a page and as an
// island compiles once per mode.
type CachesByCssMode<Value> = {
	external: Map<string, Value>;
	injected: Map<string, Value>;
};

const persistentCaches: CachesByCssMode<Built> = {
	external: new Map<string, Built>(),
	injected: new Map<string, Built>()
};

// Content hash cache to detect unchanged source files
const sourceHashCaches: CachesByCssMode<string> = {
	external: new Map<string, string>(),
	injected: new Map<string, string>()
};

export const clearSvelteCompilerCache = () => {
	persistentCaches.external.clear();
	persistentCaches.injected.clear();
	sourceHashCaches.external.clear();
	sourceHashCaches.injected.clear();
};

export type CompileSvelteOptions = {
	/** Compile the client with `css: 'external'`: each component's styles
	 *  go to a `.css` file beside its client module, which imports it, so
	 *  the bundler emits the entry's stylesheet instead of the runtime
	 *  injecting an inline `<style>` (blocked by a nonce-based CSP). Used
	 *  for islands, whose host page never server-renders their styles.
	 *  Output goes to a separate `islands/` tree. */
	externalCss?: boolean;
};

const transpiler = new Transpiler({ loader: 'ts', target: 'browser' });

const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
// Mirrors LAZY_MODULE_REGISTRY_KEY / LAZY_RESOLVED_KEY in
// src/svelte/router/lazyModule.ts (Symbol.for names, shared at runtime).
const LAZY_MODULE_REGISTRY_NAME = 'absolutejs.svelte.lazy-modules';
const LAZY_RESOLVED_NAME = 'absolutejs.svelte.lazy-resolved';
const LAZY_PRELOAD_MAX_DEPTH = 5;

/** Project-relative source path — the id that links a lazy route's
 *  server module to the client loader registered for it. */
const toSourceId = (path: string) =>
	relative(process.cwd(), path).replace(/\\/g, '/');

const removeUnusedRequireHelper = (code: string) => {
	const helperStart = code.indexOf('var __require = /* @__PURE__ */');
	if (helperStart === -1) {
		return code;
	}

	const helperEndMarker =
		"throw Error('Dynamic require of \"' + x + '\" is not supported');";
	const helperEnd = code.indexOf(helperEndMarker, helperStart);
	if (helperEnd === -1) {
		return code;
	}

	const statementEnd = code.indexOf('});', helperEnd);
	if (statementEnd === -1) {
		return code;
	}

	const stripped = `${code.slice(0, helperStart)}${code.slice(statementEnd + 3)}`;

	return /\b__require\b/.test(stripped) ? code : stripped;
};

const exists = async (path: string) => {
	try {
		await stat(path);

		return true;
	} catch {
		return false;
	}
};

const resolveRelativeModule = async (rawSpec: string, from: string) => {
	if (!rawSpec.startsWith('.')) return null;
	// `./logo.svg?component`: the file is found without its query, which
	// goes back on for the bundler's plugin to read.
	const queryAt = rawSpec.indexOf('?');
	const spec = queryAt === -1 ? rawSpec : rawSpec.slice(0, queryAt);
	const query = queryAt === -1 ? '' : rawSpec.slice(queryAt);

	const basePath = resolve(dirname(from), spec);
	const candidates = [
		basePath,
		`${basePath}.ts`,
		`${basePath}.js`,
		`${basePath}.mjs`,
		`${basePath}.cjs`,
		`${basePath}.json`,
		`${basePath}.svelte`,
		`${basePath}.svelte.ts`,
		`${basePath}.svelte.js`,
		join(basePath, 'index.ts'),
		join(basePath, 'index.js'),
		join(basePath, 'index.mjs'),
		join(basePath, 'index.cjs'),
		join(basePath, 'index.json'),
		join(basePath, 'index.svelte'),
		join(basePath, 'index.svelte.ts'),
		join(basePath, 'index.svelte.js')
	];

	const checks = await Promise.all(candidates.map(exists));
	const found = candidates.find((_, index) => checks[index]);

	return found === undefined ? null : `${found}${query}`;
};

const resolveSvelte = async (spec: string, from: string) => {
	// Try bare module imports (e.g. "@absolutejs/absolute/svelte/components/Image.svelte")
	if (!spec.startsWith('.') && !spec.startsWith('/')) {
		const resolved = resolvePackageImport(spec);

		return resolved && /\.svelte(\.(?:ts|js))?$/.test(resolved)
			? resolved
			: null;
	}

	const basePath = resolve(dirname(from), spec);
	// An `.mdx` import is a Svelte component here (build/mdx.ts).
	if (basePath.endsWith('.mdx'))
		return (await exists(basePath)) ? basePath : null;
	const explicit = /\.(svelte|svelte\.(?:ts|js))$/.test(basePath);

	if (!explicit) {
		const extensions = ['.svelte', '.svelte.ts', '.svelte.js'];
		const paths = extensions.map((ext) => `${basePath}${ext}`);
		const checks = await Promise.all(paths.map(exists));
		const match = paths.find((_, index) => checks[index]);

		return match ?? null;
	}

	if (await exists(basePath)) return basePath;
	if (!basePath.endsWith('.svelte')) return null;

	const tsPath = `${basePath}.ts`;
	if (await exists(tsPath)) return tsPath;

	const jsPath = `${basePath}.js`;
	if (await exists(jsPath)) return jsPath;

	return null;
};

const addModuleRewrite = (
	rewrites: Map<string, { server: string; client: string }>,
	rawSpec: string,
	resolvedModule: string,
	ssrOutputDir: string,
	clientOutputDir: string
) => {
	const toServer = relative(ssrOutputDir, resolvedModule).replace(/\\/g, '/');
	const toClient = relative(clientOutputDir, resolvedModule).replace(
		/\\/g,
		'/'
	);

	rewrites.set(rawSpec, {
		client:
			toClient.startsWith('.') || toClient.startsWith('/')
				? toClient
				: `./${toClient}`,
		server: toServer.startsWith('.') ? toServer : `./${toServer}`
	});
};

export const compileSvelte = async (
	entryPoints: string[],
	svelteRoot: string,
	cache: Cache = new Map(),
	isDev = false,
	stylePreprocessors?: StylePreprocessorConfig,
	options: CompileSvelteOptions = {}
) => {
	const { compile, compileModule, parse, preprocess } =
		await import('svelte/compiler');
	const externalCss = options.externalCss === true;
	const cssMode = externalCss ? 'external' : 'injected';
	const persistentCache = persistentCaches[cssMode];
	const sourceHashCache = sourceHashCaches[cssMode];

	// Generated output lives at <projectRoot>/.absolutejs/generated/svelte/.
	// See `src/utils/generatedDir.ts` for rationale (keeps `src/` clean).
	const generatedDir = externalCss
		? join(getFrameworkGeneratedDir('svelte'), 'islands')
		: getFrameworkGeneratedDir('svelte');
	const clientDir = join(generatedDir, 'client');
	const indexDir = join(generatedDir, 'indexes');
	const serverDir = join(generatedDir, 'server');

	await Promise.all(
		[clientDir, indexDir, serverDir].map((dir) =>
			mkdir(dir, { recursive: true })
		)
	);

	const dev = env.NODE_ENV !== 'production';

	const build = async (src: string) => {
		const memoized = cache.get(src);
		if (memoized) return memoized;

		/* An `.mdx` page or import is compiled as the Svelte component it
		 * is written as (build/mdx.ts). */
		const text = await file(src).text();
		const onDisk = src.endsWith('.mdx')
			? await mdxSource(src, text, 'svelte')
			: text;
		/* A file route's layouts are wrapped around its markup in the
		 * SOURCE, before anything else looks at it: Svelte renders from one
		 * compiled module that both the server and the client load, so
		 * there is no second place for the composition to disagree with.
		 * The injected imports are also what make the layouts compile —
		 * children are discovered from a route's imports below. */
		const layouts = fileRouteFor(src)?.layouts ?? [];
		/* A layout's own islands get a derived `persist` key, so they keep
		 * running across the routes under it (build/layoutIslandPersist.ts). */
		const source = withLayoutIslandPersist(onDisk, src, 'svelte');
		const raw =
			layouts.length > 0
				? (wrapSvelteRouteLayouts(
						source,
						{
							specifiers: layouts.map((layout) =>
								layoutSpecifier(src, layout)
							)
						},
						parse
					) ?? source)
				: source;
		const islandMetadataExports = buildIslandMetadataExports(raw);

		// Check if source is unchanged since last compilation. Disk-check
		// the cached outputs too: an external process can wipe
		// `.absolutejs/generated` while our in-memory cache still claims
		// to have written there, and a later bundle pass would then
		// fail to resolve the missing component.
		const contentHash = Bun.hash(raw).toString(BASE_36_RADIX);
		const prevHash = sourceHashCache.get(src);
		const persistent = persistentCache.get(src);

		if (
			prevHash === contentHash &&
			persistent &&
			existsSync(persistent.ssr) &&
			existsSync(persistent.client) &&
			(!persistent.css || existsSync(persistent.css))
		) {
			cache.set(src, persistent);

			return persistent;
		}

		sourceHashCache.set(src, contentHash);
		const isModule =
			src.endsWith('.svelte.ts') || src.endsWith('.svelte.js');
		// The router's pages load when first shown (svelte/lowerRoutePages.ts),
		// the same for the server module and the browser one.
		const routed = isModule
			? raw
			: (lowerSvelteRoutePages(raw, parse) ?? raw);
		// `<Hydrate never>`: children on the server, nothing in the browser.
		const regionsServer = isModule
			? { code: routed, transformed: false }
			: lowerSvelteHydrateSyntax(routed, 'server');
		const regionsClient = isModule
			? regionsServer
			: lowerSvelteHydrateSyntax(routed, 'client');
		const loweredAwaitServerSource = isModule
			? { code: raw, transformed: false }
			: lowerSvelteAwaitSlotSyntax(regionsServer.code, src);
		const loweredAwaitClientSource = isModule
			? loweredAwaitServerSource
			: lowerSvelteAwaitSlotSyntax(regionsClient.code, src);
		const loweredServerSource = isModule
			? loweredAwaitServerSource
			: lowerSvelteIslandSyntax(loweredAwaitServerSource.code, 'server');
		const loweredClientSource = isModule
			? loweredAwaitClientSource
			: lowerSvelteIslandSyntax(loweredAwaitClientSource.code, 'client');
		/* Svelte's async mode: on for a component the lowerings rewrote
		 * (they emit `await` in markup), and for every component when the
		 * config asks for it (`svelte.async`). */
		const compileAsync =
			svelteAsyncEnabled() ||
			regionsServer.transformed ||
			loweredAwaitServerSource.transformed ||
			loweredAwaitClientSource.transformed ||
			loweredServerSource.transformed ||
			loweredClientSource.transformed;
		const svelteStylePreprocessor =
			createSvelteStylePreprocessor(stylePreprocessors);
		const preprocessedServer = isModule
			? loweredServerSource.code
			: (
					await preprocess(
						loweredServerSource.code,
						svelteStylePreprocessor
					)
				).code;
		const preprocessedClient = isModule
			? loweredClientSource.code
			: (
					await preprocess(
						loweredClientSource.code,
						svelteStylePreprocessor
					)
				).code;
		const transpiledServer =
			src.endsWith('.ts') || src.endsWith('.svelte.ts')
				? transpiler.transformSync(preprocessedServer)
				: preprocessedServer;
		const transpiledClient =
			src.endsWith('.ts') || src.endsWith('.svelte.ts')
				? transpiler.transformSync(preprocessedClient)
				: preprocessedClient;

		// A file route (src/build/fileRoutes.ts) compiles to `pages/<name>`
		// under its flat page name, exactly where a page in `pages/` lands,
		// so its manifest keys and dev index match every other page.
		const fileRoute = fileRouteFor(src);
		const rawRel = fileRoute
			? 'pages'
			: dirname(relative(svelteRoot, src)).replace(/\\/g, '/');
		// When a source file lives outside svelteRoot (e.g. src/svelte/components/Head.svelte
		// imported from example/svelte/pages/), the relative path starts with "../".
		// Use cwd-relative path so compiled output stays inside generated/.
		// On Windows a file on another drive has no relative path at all:
		// `relative` returns it absolute (`D:/…`), and its drive becomes a
		// plain directory name under `_ext/`.
		const relDir =
			rawRel.startsWith('..') || isAbsolute(rawRel)
				? `_ext/${relative(process.cwd(), dirname(src))
						.replace(/\\/g, '/')
						.replace(/^([A-Za-z]):\//, '$1/')}`
				: rawRel;
		const baseName =
			fileRoute?.name ??
			basename(src).replace(/\.(?:svelte(\.(ts|js))?|mdx)$/, '');

		const staticImportPaths = Array.from(
			transpiledServer.matchAll(/from\s+['"]([^'"]+)['"]/g)
		)
			.map((match) => match[1])
			.filter((path): path is string => path !== undefined);
		// `import('./Page.svelte')` — a lazy `<Route loader>` (or any other
		// dynamic import). The child must be compiled like a static one; the
		// client bundle splits it into its own chunk.
		const dynamicImportPaths = Array.from(
			transpiledServer.matchAll(DYNAMIC_IMPORT_PATTERN)
		)
			.map((match) => match[1])
			.filter((path): path is string => path !== undefined);
		const importPaths = Array.from(
			new Set([...staticImportPaths, ...dynamicImportPaths])
		);

		const resolvedModuleImports = await Promise.all(
			importPaths.map((importPath) =>
				resolveRelativeModule(importPath, src)
			)
		);
		const resolvedImports = await Promise.all(
			importPaths.map((importPath) => resolveSvelte(importPath, src))
		);
		const childSources = resolvedImports.filter(
			(path): path is string => path !== null
		);
		// For the cache they fill: each child is read back from it below.
		await Promise.all(childSources.map((child) => build(child)));
		// Build a map of original import specifiers to the correct path from the
		// generated output file. Svelte child components may point to compiled
		// siblings; plain TS/JS helpers should resolve back to their original
		// source modules because they are not separately compiled here.
		const externalRewrites = new Map<
			string,
			{ server: string; client: string }
		>();
		const ssrOutputDir = dirname(join(serverDir, relDir, `${baseName}.js`));
		const clientOutputDir = dirname(
			join(clientDir, relDir, `${baseName}.js`)
		);

		for (let idx = 0; idx < importPaths.length; idx++) {
			const rawSpec = importPaths[idx];
			if (!rawSpec) continue;
			const resolved = resolvedImports[idx];
			const resolvedModule = resolvedModuleImports[idx];

			if (!resolved && resolvedModule)
				addModuleRewrite(
					externalRewrites,
					rawSpec,
					resolvedModule,
					ssrOutputDir,
					clientOutputDir
				);
			if (!resolved) continue;

			const childRel = relative(svelteRoot, resolved).replace(/\\/g, '/');
			// A file route's output no longer mirrors its source folder, so
			// even its in-tree children need explicit paths.
			if (!childRel.startsWith('..') && !fileRoute) continue;

			const childBuilt = cache.get(resolved);
			if (!childBuilt) continue;

			const origSpec = rawSpec.replace(
				/\.(?:svelte(?:\.(?:ts|js))?|mdx)$/,
				'.js'
			);
			const toServer = relative(ssrOutputDir, childBuilt.ssr).replace(
				/\\/g,
				'/'
			);
			const toClient = relative(
				clientOutputDir,
				childBuilt.client
			).replace(/\\/g, '/');

			externalRewrites.set(origSpec, {
				client: toClient.startsWith('.') ? toClient : `./${toClient}`,
				server: toServer.startsWith('.') ? toServer : `./${toServer}`
			});
		}

		const rewriteExternalImports = (
			code: string,
			mode: 'server' | 'client'
		) => {
			let result = code;

			// The whole quoted specifier: rewriting `./logo.svg` must not
			// take the front of `./logo.svg?component`.
			for (const [origSpec, paths] of externalRewrites) {
				const target = mode === 'server' ? paths.server : paths.client;
				result = result
					.replaceAll(`'${origSpec}'`, `'${target}'`)
					.replaceAll(`"${origSpec}"`, `"${target}"`);
			}

			return result;
		};

		const generate = (mode: 'server' | 'client') => {
			const transpiled =
				mode === 'server' ? transpiledServer : transpiledClient;
			// Streamed {#await} branches take the scoped-CSS class Svelte
			// gives this compile of the component.
			const scopeClass = createAwaitScopeClassCapture();
			const compiled = isModule
				? compileModule(transpiled, {
						dev: mode === 'client' && dev,
						experimental: {
							async: compileAsync
						},
						filename: src
					})
				: compile(transpiled, {
						css:
							externalCss && mode === 'client'
								? 'external'
								: 'injected',
						cssHash: scopeClass.cssHash,
						dev: mode === 'client' && dev,
						experimental: {
							async: compileAsync
						},
						filename: src,
						generate: mode,
						// Both sides, not only the client: with `hmr` Svelte
						// stops treating a lone component as standalone and
						// gives it an anchor comment. A server render without
						// those anchors fails to hydrate against an HMR client
						// (every page wrapped in <Router>, for one).
						hmr: isDev
					});
			const compiledJs = compiled.js;
			let code = scopeClass
				.apply(compiledJs.code)
				.replace(/\.(?:svelte(?:\.(?:ts|js))?|mdx)(['"])/g, '.js$1');
			// For client dev builds: replace import.meta.hot with our
			// accept registry so $.hmr() wrapper + accept callback are
			// both active. This enables component-level HMR swaps.
			if (mode === 'client' && isDev) {
				const moduleKey = `/@src/${relative(process.cwd(), src).replace(
					/\\/g,
					'/'
				)}`;
				code = code.replace(
					/if\s*\(import\.meta\.hot\)\s*\{/,
					`if (typeof window !== "undefined") {\n` +
						`  if (!window.__SVELTE_HMR_ACCEPT__) window.__SVELTE_HMR_ACCEPT__ = {};\n` +
						`  var __hmr_accept = function(cb) { window.__SVELTE_HMR_ACCEPT__[${JSON.stringify(moduleKey)}] = cb; };`
				);
				code = code.replace(
					/import\.meta\.hot\.accept\(/g,
					'__hmr_accept('
				);

				// State preservation is handled at runtime by the patched
				// $.hmr() function (collect_state/restore_state). No
				// State preservation handled by Svelte's $.hmr() runtime.
			}

			if (mode === 'client') {
				code = removeUnusedRequireHelper(code);
			}

			code += islandMetadataExports;

			const css =
				!isModule && externalCss && mode === 'client'
					? (compiled.css?.code ?? '').trim()
					: '';

			return { code, css, map: compiledJs.map };
		};

		const ssrPath = join(serverDir, relDir, `${baseName}.js`);
		const clientPath = join(clientDir, relDir, `${baseName}.js`);

		// Lazy route support (see src/svelte/router/lazyModule.ts): the
		// server module names its source so the page handler can tell the
		// browser which lazy modules a page rendered, and the client module
		// registers a loader for every `.svelte` file it imports
		// dynamically, so the hydration entry can load those modules before
		// it hydrates.
		const lazyRegistrations = dynamicImportPaths
			.map((spec) => {
				const resolvedChild =
					resolvedImports[importPaths.indexOf(spec)];
				if (!resolvedChild) return '';
				const jsSpec = spec.replace(
					/\.(?:svelte(?:\.(?:ts|js))?|mdx)$/,
					'.js'
				);
				const clientSpec =
					externalRewrites.get(jsSpec)?.client ?? jsSpec;

				return lazyModuleRegistration(
					toSourceId(resolvedChild),
					clientSpec
				);
			})
			.join('');
		const sourceExport = (code: string) => {
			const sourceId = JSON.stringify(toSourceId(src));
			const componentName = /export default function ([\w$]+)\s*\(/.exec(
				code
			)?.[1];
			const componentStamp = componentName
				? `\n${componentName}.${LAZY_SOURCE_EXPORT} = ${sourceId};`
				: '';

			return `\nexport const ${LAZY_SOURCE_EXPORT} = ${sourceId};${componentStamp}`;
		};

		await Promise.all([
			mkdir(dirname(ssrPath), { recursive: true }),
			mkdir(dirname(clientPath), { recursive: true })
		]);

		// Inline Svelte's compiler-emitted sourcemap on each intermediate.
		// All later transforms (`rewriteExternalImports`, the `.svelte → .js`
		// extension replace, the HMR-client wrapping for client mode) are
		// string-level edits that do not move line boundaries, so the map
		// applies directly to the written intermediate JS. `Bun.build`
		// composes this through to the final hashed bundle (with
		// `sourcemap: 'inline'`), and `chainBundleInlineSourcemap`
		// stitches the chain because Bun.build doesn't honour input
		// inline sourcemaps yet (docs/BUN_SOURCEMAP_CHAIN_BUG.md).
		const inlineMap = (map: unknown) =>
			map
				? `${inlineSourceMapComment(withResolvedSources(map, src))}\n`
				: '';

		let cssFile: string | undefined;
		if (isModule) {
			const generated = generate('client');
			const bundle =
				rewriteExternalImports(generated.code, 'client') +
				inlineMap(generated.map);
			await Promise.all([
				write(ssrPath, bundle),
				write(clientPath, bundle)
			]);
		} else {
			const serverGen = generate('server');
			const clientGen = generate('client');
			const serverCode = rewriteExternalImports(serverGen.code, 'server');
			const serverBundle =
				serverCode +
				sourceExport(serverCode) +
				inlineMap(serverGen.map);
			// External CSS (islands): the styles go beside the client
			// module, which imports them so the bundler emits them as the
			// entry's stylesheet. The import goes last (imports hoist) so
			// it shifts no line the inline sourcemap points at.
			const cssPath = clientPath.replace(/\.js$/, '.css');
			const cssImport = clientGen.css
				? `\nimport ${JSON.stringify(`./${basename(cssPath)}`)};\n`
				: '';
			const clientBundle =
				rewriteExternalImports(clientGen.code, 'client') +
				lazyRegistrations +
				cssImport +
				inlineMap(clientGen.map);
			cssFile = clientGen.css ? cssPath : undefined;
			await Promise.all([
				write(ssrPath, serverBundle),
				write(clientPath, clientBundle),
				...(clientGen.css ? [write(cssPath, clientGen.css)] : [])
			]);
		}

		const built: Built = {
			client: clientPath,
			css: cssFile,
			isModule,
			ssr: ssrPath
		};
		cache.set(src, built);
		persistentCache.set(src, built);

		return built;
	};

	const roots = await Promise.all(entryPoints.map(build));

	// Runes modules (`.svelte.ts`) can land in the entry list during dev
	// rebuilds (the changed file itself is passed alongside its importers).
	// They compile fine as dependencies but have no component default
	// export — synthesizing a hydration index for one produces a client
	// bundle that fails with `No matching export … for import "default"`.
	const componentRoots = roots.filter((root) => !root.isModule);

	await Promise.all(
		componentRoots.map(async ({ client }) => {
			const relClientDir = dirname(relative(clientDir, client));
			const name = basename(client, extname(client));
			const indexPath = join(indexDir, relClientDir, `${name}.js`);
			const importRaw = relative(dirname(indexPath), client)
				.split(sep)
				.join('/');
			const importPath =
				importRaw.startsWith('.') || importRaw.startsWith('/')
					? importRaw
					: `./${importRaw}`;
			const hmrImports = isDev
				? `window.__HMR_FRAMEWORK__ = "svelte";\nimport "${hmrClientPath}";\n`
				: '';
			const bootstrap = `${hmrImports}import Component from "${importPath}";
import { hydrate, mount, unmount } from "svelte";
import { createSubscriber } from "svelte/reactivity";
import { prepareBrowserTranslationHydration } from "@absolutejs/absolute/client";

var initialProps = (typeof window !== "undefined" && window.__INITIAL_PROPS__) ? window.__INITIAL_PROPS__ : {};
var isHMR = typeof window !== "undefined" && window.__SVELTE_COMPONENT__ !== undefined;
var isSsrDirty = typeof window !== "undefined" && window.__SSR_DIRTY__;
var isClientRender = typeof window !== "undefined" && window.__ABSOLUTE_PAGE_RENDER_MODE__ === "client";
var shouldHydrate = typeof window === "undefined" || isClientRender ? false : true;
var component;

/* The page's props, as something that can change after it is mounted
 * (client/refreshInPlace.ts).
 *
 * Svelte reads a component's props each time something that uses them
 * re-runs, so the page is given an object that hands back the CURRENT
 * props and says so to whatever read it: when a refresh brings new
 * ones, everything that read a prop runs again and nothing else does.
 * The component is never unmounted, so its own state is untouched.
 * \`createSubscriber\` is Svelte's way of tying an outside source of
 * change into its reactivity. */
var currentProps = initialProps;
var announceProps;
var readingProps = createSubscriber(function (update) {
  announceProps = update;
  return function () { announceProps = undefined; };
});
var liveProps = new Proxy({}, {
  get: function (_target, key) { readingProps(); return currentProps[key]; },
  has: function (_target, key) { readingProps(); return key in currentProps; },
  ownKeys: function () { readingProps(); return Reflect.ownKeys(currentProps); },
  getOwnPropertyDescriptor: function (_target, key) {
    readingProps();
    var found = Reflect.getOwnPropertyDescriptor(currentProps, key);
    return found ? { configurable: true, enumerable: found.enumerable, value: found.value, writable: true } : undefined;
  }
});
var target = document.getElementById(${JSON.stringify(SVELTE_PAGE_ROOT_ID)}) || document.body;

/* The island markup the server rendered, kept for the client render of
 * the same page: each island slot lowers to an {@html} expression reading
 * this snapshot (svelte/resolveIslandHtml.browser.ts), so hydration finds
 * the markup the server wrote inside the slot instead of an empty one.
 *
 * It used to ALSO switch the page to mount() below, which duplicated the
 * whole page: mount appends, so the server's markup stayed and a second
 * copy went in after it. Every selector then found the dead first copy --
 * a page that rendered twice and responded to nothing. That branch was
 * unreachable until the flag that disabled hydration stopped counting
 * island lowering, which is how two defects hid behind each other. That
 * flag is gone entirely now: a streamed await block no longer turns
 * hydration off either. */
if (typeof window !== "undefined") {
  var islandSlots = document.querySelectorAll("[data-absolute-island-slot]");
  var islandHtml = {};
  for (var index = 0; index < islandSlots.length; index += 1) {
    var slot = islandSlots[index];
    var slotId = slot.getAttribute("data-absolute-island-slot");
    if (!slotId) continue;
    islandHtml[slotId] = slot.innerHTML;
  }
  window.__ABS_SVELTE_ISLAND_HTML__ = islandHtml;
}

// Lazy <Route>s the server rendered: load their modules before hydrating,
// so the first client render already has the components and matches the
// server HTML (no pending flash, no hydration mismatch).
var lazyRoutes = typeof window !== "undefined" && !isHMR ? window.__ABS_SVELTE_LAZY_ROUTES__ : undefined;
if (lazyRoutes) {
  var lazyResolved = globalThis[Symbol.for(${JSON.stringify(LAZY_RESOLVED_NAME)})] || (globalThis[Symbol.for(${JSON.stringify(LAZY_RESOLVED_NAME)})] = {});
  var preloadLazyRoutes = function (depth) {
    var lazyModules = globalThis[Symbol.for(${JSON.stringify(LAZY_MODULE_REGISTRY_NAME)})];
    var waiting = Object.keys(lazyRoutes).filter(function (pattern) {
      return !(pattern in lazyResolved) && lazyModules !== undefined && lazyModules.has(lazyRoutes[pattern]);
    });
    if (waiting.length === 0 || depth >= ${LAZY_PRELOAD_MAX_DEPTH}) return Promise.resolve();
    return Promise.all(waiting.map(function (pattern) {
      return lazyModules.get(lazyRoutes[pattern])().then(
        function (mod) { lazyResolved[pattern] = mod; },
        function () { lazyResolved[pattern] = null; }
      );
    })).then(function () { return preloadLazyRoutes(depth + 1); });
  };
  await preloadLazyRoutes(0);
}

// <Hydrate never> regions: the client template renders each one empty
// (svelte/lowerHydrateSyntax.ts), so their server markup is moved out of
// the way while Svelte hydrates or mounts, and put back after.
var regionSelector = "[data-absolute-region]";
var outermostRegions = function () {
  return Array.prototype.filter.call(target.querySelectorAll(regionSelector), function (region) {
    return !(region.parentElement && region.parentElement.closest(regionSelector));
  });
};
var detachedRegions = outermostRegions().map(function (region) {
  var held = document.createDocumentFragment();
  while (region.firstChild) held.appendChild(region.firstChild);
  return held;
});

if (isHMR) {
  if (typeof window.__SVELTE_UNMOUNT__ === "function") {
    try { window.__SVELTE_UNMOUNT__(); } catch (err) { /* ignore */ }
  }
  component = mount(Component, { target, props: liveProps });
} else if (isClientRender) {
  component = mount(Component, { target, props: liveProps });
} else if (!shouldHydrate) {
  component = undefined;
} else if (isSsrDirty) {
  component = mount(Component, { target, props: liveProps });
} else {
  var restoreTranslation = prepareBrowserTranslationHydration(target);
  try {
    component = hydrate(Component, { target, props: liveProps });
  } finally {
    restoreTranslation();
  }
}

outermostRegions().forEach(function (region, index) {
  var held = detachedRegions[index];
  if (held && !region.firstChild) region.appendChild(held);
});

if (typeof window !== "undefined") {
  window.__SVELTE_COMPONENT__ = component;
  window.__SVELTE_UNMOUNT__ = function() { if (component) { unmount(component); } };
  window.__ABSOLUTE_PAGE_READY__ = Promise.resolve();
  window.__ABSOLUTE_PAGE_DISPOSE__ = function() {
    if (component) { unmount(component); }
    component = undefined;
    window.__SVELTE_COMPONENT__ = undefined;
    window.__SVELTE_UNMOUNT__ = undefined;
    window.__ABSOLUTE_PAGE_UPDATE__ = undefined;
  };
  window.__ABSOLUTE_PAGE_UPDATE__ = function(nextProps) {
    if (!component) return false;
    currentProps = nextProps;
    window.__INITIAL_PROPS__ = nextProps;
    if (announceProps) announceProps();
    return true;
  };
  // Which page this is, for a refresh to check the data is for it.
  window.__ABSOLUTE_PAGE_UPDATE__.index = import.meta.url;
  window.__SVELTE_REMOUNT__ = function(props) {
    if (typeof window.__SVELTE_UNMOUNT__ === "function") {
      try { window.__SVELTE_UNMOUNT__(); } catch (err) { /* ignore */ }
    }
    component = mount(Component, { target, props });
    window.__SVELTE_COMPONENT__ = component;
    window.__SVELTE_UNMOUNT__ = function() { if (component) { unmount(component); } };
  };
  window.__ABS_SLOT_HYDRATION_PENDING__ = shouldHydrate;
  var releaseStreamingSlots = function() {
    window.__ABS_SLOT_HYDRATION_PENDING__ = false;
    if (typeof window.__ABS_SLOT_FLUSH__ === "function") {
      window.__ABS_SLOT_FLUSH__();
    }
  };
  if (shouldHydrate && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(function() {
      requestAnimationFrame(releaseStreamingSlots);
    });
  } else if (typeof window.__ABS_SLOT_FLUSH__ === "function") {
    window.__ABS_SLOT_FLUSH__();
  } else if (typeof setTimeout === "function") {
    setTimeout(releaseStreamingSlots, 0);
  }
}`;

			await mkdir(dirname(indexPath), { recursive: true });

			// `navigation: true` installs the layer from here rather than
			// from every page component (build/navigationAutoEnable.ts).
			return write(indexPath, withNavigationAutoEnable(bootstrap));
		})
	);

	return {
		// Actual client component paths (for official HMR module imports)
		svelteClientPaths: roots.map(({ client }) => client),
		// Index paths (entry points for hydration) — component entries only;
		// runes modules have no index (see componentRoots above).
		svelteIndexPaths: componentRoots.map(({ client }) => {
			const rel = dirname(relative(clientDir, client));

			return join(indexDir, rel, basename(client));
		}),
		svelteServerPaths: roots.map(({ ssr }) => ssr)
	};
};
