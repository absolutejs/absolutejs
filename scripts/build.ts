import { $, type BunPlugin } from 'bun';
import { rmSync } from 'node:fs';
import {
	rm,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	stat,
	writeFile
} from 'node:fs/promises';
import { dirname, join, resolve, relative } from 'node:path';
import type { AngularCompilerOptions } from '@angular/compiler-cli';
import ts from 'typescript';
import { RUNTIME_NODE_ENV_DEFINE } from './runtimeNodeEnv';

/* The two vendored Angular translator files have a top-level static
   `import * as o from '@angular/compiler';`. Because `@angular/compiler`
   is in EXTERNALS, that bare specifier survives unchanged into
   `dist/index.js`, so any project that imports `@absolutejs/absolute`
   without `@angular/compiler` installed (Vue/Svelte/React-only) fails
   at module load: `Cannot find module '@angular/compiler'`.

   This plugin rewrites that single line at bundle time into a
   `require('@angular/compiler')` guarded by a deep-proxy stub fallback.
   The on-disk source stays vendored verbatim — re-pulling from upstream
   does not require re-patching, as long as the static import shape
   matches the regex below. The translator is only ever invoked from
   Angular HMR code paths, which never execute in non-Angular projects,
   so the stub branch is never exercised functionally. */
const lazyAngularCompilerPlugin: BunPlugin = {
	name: 'absolutejs-lazy-angular-compiler',
	setup(build) {
		const targetPattern =
			/vendor[\\/]translator[\\/](?:translator|typescript_translator)\.ts$/;
		const importPattern =
			/^\s*import\s+\*\s+as\s+o\s+from\s+['"]@angular\/compiler['"];?\s*$/m;
		const replacement =
			"const o = (() => { try { return require('@angular/compiler'); } " +
			'catch { const stub = new Proxy(function () {}, { ' +
			'apply: () => stub, construct: () => stub, get: () => stub }); ' +
			'return stub; } })();';

		build.onLoad({ filter: targetPattern }, async (args) => {
			const source = await readFile(args.path, 'utf8');
			if (!importPattern.test(source)) {
				throw new Error(
					`absolutejs-lazy-angular-compiler: expected static \`import * as o from '@angular/compiler'\` in ${args.path}; vendor file may have changed shape — re-check the patch.`
				);
			}

			return {
				contents: source.replace(importPattern, replacement),
				loader: 'ts'
			};
		});
	}
};

const DIST = 'dist';
const BUILD_LOCK_DIR = '.absolute-build.lock';
const BUILD_LOCK_TIMEOUT_MS = 120_000;
const BUILD_LOCK_STALE_MS = 10 * 60_000;

const runSequentially = <Item>(
	items: Item[],
	action: (item: Item) => Promise<void>
) =>
	items.reduce(
		(chain, item) => chain.then(() => action(item)),
		Promise.resolve()
	);

const isAlreadyExistsError = (error: unknown) =>
	error instanceof Error && 'code' in error && error.code === 'EEXIST';

const removeStaleBuildLock = async () => {
	try {
		const lockStat = await stat(BUILD_LOCK_DIR);
		if (Date.now() - lockStat.mtimeMs <= BUILD_LOCK_STALE_MS) return;
		await rm(BUILD_LOCK_DIR, {
			force: true,
			recursive: true
		});
	} catch {
		// The lock was removed between attempts.
	}
};

const acquireBuildLock = async (start = Date.now()) => {
	try {
		await mkdir(BUILD_LOCK_DIR);
		await writeFile(
			join(BUILD_LOCK_DIR, 'owner'),
			`${process.pid}\n${new Date().toISOString()}\n`
		);
	} catch (error) {
		if (!isAlreadyExistsError(error)) throw error;
		await removeStaleBuildLock();

		if (Date.now() - start > BUILD_LOCK_TIMEOUT_MS) {
			throw new Error(
				`Timed out waiting for build lock: ${BUILD_LOCK_DIR}`,
				{ cause: error }
			);
		}

		await Bun.sleep(250);

		await acquireBuildLock(start);
	}
};

/**
 * Deletes `path` when this process ends, however it ends, and returns a
 * function that deletes it now and cancels the handler.
 *
 * Every failure in this build reports its own diagnostics and calls
 * `process.exit(1)`, which runs no `finally` block. Anything those blocks
 * were meant to clean up therefore survives a failed build: the build lock,
 * which then makes the *next* build wait for a process that is already gone,
 * and the Angular compiler's workspace, which accumulates one directory per
 * failure at the repo root. An `exit` handler is the one hook `process.exit`
 * still runs, so cleanup registered here happens on every path.
 */
const removeOnExit = (path: string) => {
	const remove = () => {
		try {
			rmSync(path, { force: true, recursive: true });
		} catch {
			/* already gone */
		}
	};
	process.on('exit', remove);

	return () => {
		process.off('exit', remove);
		remove();
	};
};

const withBuildLock = async (action: () => Promise<void>) => {
	await acquireBuildLock();
	const releaseLock = removeOnExit(BUILD_LOCK_DIR);
	try {
		await action();
	} finally {
		releaseLock();
	}
};

const SERVER_ENTRY_POINTS = [
	'src/core/computeFiles.ts',
	'src/core/gracefulShutdown.ts',
	'src/runtime/clientAssetArchive.ts',
	'src/runtime/productionTls.ts',
	'src/index.ts',
	'src/build.ts',
	// Published as `@absolutejs/absolute/replacements`: the tooling
	// replacements catalog the platform's portal and Studio read.
	'src/migrate/replacements.ts',
	// Published as `@absolutejs/absolute/server-only`. Its own entry point,
	// not a re-export: importing it must pull in nothing else.
	'src/serverOnly.ts',
	// Published as `@absolutejs/absolute/shutdown`: the drain, without the
	// framework behind it, for servers that are not framework apps.
	'src/shutdown.ts',
	// Published as `@absolutejs/absolute/health`: checks for
	// `@absolutejs/health`, read only by apps that install it.
	'src/health/index.ts',
	'src/tunnel.ts',
	// Published as `@absolutejs/absolute/testing`. Its own entry point so a
	// test harness never pulls the build pipeline into a project's bundle.
	'src/testing/index.ts',
	// Published as `@absolutejs/absolute/testing/preload`: the `bun test`
	// preload `absolute test` passes, and a project's bunfig.toml can name.
	'src/testing/preload.ts',
	'src/angular/browser.ts',
	// Published as `@absolutejs/absolute/angular/localize`: what a page's
	// generated index imports when `angular.localize` is on.
	'src/angular/localizeBrowser.ts',
	'src/i18n/index.ts',
	'src/islands/browser.ts',
	'src/islands/index.ts',
	'src/mobile/browser.ts',
	'src/mobile/syncServer.ts',
	'src/mobile/index.ts',
	// Published as `@absolutejs/absolute/next`, `/next/router` and
	// `/next/navigation`: what a converted Next.js app imports
	// (docs/NEXTJS_MIGRATION_PLAN.md). The server adapters stay out of
	// the two hook modules, which ship to the browser.
	'src/next/index.ts',
	'src/next/router.tsx',
	'src/next/navigation.ts',
	'src/next/dynamic.tsx',
	'src/next/error.tsx',
	'src/next/app.tsx',
	// Its browser half: a server-only `_document` is never loaded there.
	'src/next/app.browser.tsx',
	'src/next/document.tsx',
	'src/next/server.ts',
	'src/next/headers.ts',
	'src/next/font.tsx',
	'src/next/env.ts',
	// `/next/styled-jsx`, `/next/styled-jsx-css`: what `styled-jsx` and
	// `styled-jsx/css` imports become.
	'src/next/styledJsx.tsx',
	'src/next/styledJsxCss.ts',
	// `/next/link`, `/next/image`, `/next/script`, `/next/head`: Next's
	// module shapes, for Next.js libraries a converted app keeps
	// (build/nextPackagesPlugin.ts).
	'src/next/link.tsx',
	'src/next/image.tsx',
	'src/next/script.tsx',
	'src/next/head.tsx',
	'src/next/cache.ts',
	'src/next/thirdParties.tsx',
	// `/next/island`: a converted `'use client'` component as an island,
	// with its browser half for pages that hydrate.
	'src/next/island.tsx',
	'src/next/island.browser.tsx',
	// `/next/action`: a server action's stand-in where the browser calls it.
	'src/next/action.ts',
	'src/react/index.ts',
	'src/react/browser.ts',
	'src/react/server.ts',
	'src/react/router/index.ts',
	'src/react/router/browser.ts',
	'src/react/jsxRuntimeCompat.ts',
	'src/react/jsxDevRuntimeCompat.ts',
	'src/react/components/index.ts',
	'src/react/hooks/index.ts',
	'src/core/streamingSlotRegistrar.ts',
	'src/core/streamingSlotRegistry.ts',
	'src/svelte/index.ts',
	'src/svelte/browser.ts',
	'src/svelte/server.ts',
	'src/vue/index.ts',
	'src/vue/browser.ts',
	'src/vue/server.ts',
	'src/vue/routeStyles.ts',
	'src/vue/components/index.ts',
	'src/vue/components/Image.ts'
];

const EXTERNALS = [
	// Its Node loader resolves content_tag_bg.wasm relative to its own file.
	// Bundling it captures the build machine's directory in the package.
	'content-tag',
	// The Angular browser entry re-exports the precompiled components
	// (src/angular/browser.ts); the package resolves its own subpath.
	'@absolutejs/absolute/angular/components',
	'@absolutejs/compute/*',
	'@absolutejs/doctor',
	// Type-only in the health entry; never bundled.
	'@absolutejs/health',
	'react',
	'react-dom',
	'react-router',
	'vue',
	'@vue/compiler-sfc',
	'vue/server-renderer',
	'svelte',
	'svelte/compiler',
	'svelte/server',
	'elysia',
	'elysia/*',
	// Form actions re-check bodies with the same TypeBox Elysia uses.
	'typebox',
	'typebox/*',
	'@elysia/openapi',
	'@elysia/server-timing',
	'@elysia/static',
	'@angular/compiler-cli',
	'@angular/compiler',
	'@angular/core',
	'@angular/common',
	'@angular/localize',
	'@angular/localize/*',
	'@angular/platform-browser',
	'@angular/platform-server',
	'@angular/ssr',
	'zone.js',
	'@tailwindcss/oxide',
	'@absolutejs/pwa',
	'@absolutejs/pwa/*',
	'typescript',
	'debug',
	'sharp',
	// Optional database drivers `absolute db` loads only for SQL Server
	// and remote libSQL/Turso; they must resolve from the user's project.
	'@libsql/client',
	'mssql',
	// Optional: MDX files compile with the project's own copy.
	'@mdx-js/mdx'
];

/* The config server bundles React (for SSR) so it works even in
   Svelte/Vue/Angular-only projects that never installed React. ESLint and
   Elysia stay external — every consuming project already has them, and the
   user's ESLint must be the one that resolves their config + plugins. */
const CONFIG_SERVER_EXTERNALS = [
	...EXTERNALS.filter((dep) => dep !== 'react' && dep !== 'react-dom'),
	'eslint',
	'eslint/use-at-your-own-risk',
	'prettier'
];

const buildConfig = async () => {
	console.log('Building Absolute Config (server)...');
	const configServerBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/cli/config/server.ts'],
		external: CONFIG_SERVER_EXTERNALS,
		jsx: { development: false },
		outdir: join(DIST, 'cli', 'config'),
		target: 'bun'
	});

	if (!configServerBuild.success) {
		console.error('Absolute Config server build failed:');
		for (const log of configServerBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building Absolute Config (client)...');
	const configClientBuild = await Bun.build({
		define: {
			...RUNTIME_NODE_ENV_DEFINE,
			__ABSOLUTE_PRODUCTION_ENTRY__: 'true'
		},
		entrypoints: ['src/cli/config/client.tsx'],
		jsx: { development: false },
		minify: true,
		outdir: join(DIST, 'cli', 'config'),
		target: 'browser'
	});

	if (!configClientBuild.success) {
		console.error('Absolute Config client build failed:');
		for (const log of configClientBuild.logs) console.error(log);
		process.exit(1);
	}
};

const build = async () => {
	console.log('Cleaning dist/...');
	await rm(DIST, { force: true, recursive: true });

	console.log('Building server entry points...');
	const serverOptions: Omit<import('bun').BuildConfig, 'entrypoints'> = {
		define: RUNTIME_NODE_ENV_DEFINE,
		external: EXTERNALS,
		jsx: { development: false },
		outdir: DIST,
		plugins: [lazyAngularCompilerPlugin],
		root: 'src',
		sourcemap: 'linked',
		target: 'bun'
	};
	const serverBuild = await Bun.build({
		...serverOptions,
		entrypoints: SERVER_ENTRY_POINTS
	});
	if (!serverBuild.success) throw new AggregateError(serverBuild.logs);

	// Bun shares the live export set across entries in a build. The build
	// API needs the whole compiler, but these handlers only import the JIT.
	const angularHandlers = await Bun.build({
		...serverOptions,
		entrypoints: ['src/angular/index.ts', 'src/angular/server.ts']
	});
	if (!angularHandlers.success)
		throw new AggregateError(angularHandlers.logs);

	// Resolve dev guards before imports are flattened. Ordinary package
	// imports still read NODE_ENV at runtime.
	const production = await Bun.build({
		...serverOptions,
		define: {
			...RUNTIME_NODE_ENV_DEFINE,
			__ABSOLUTE_PRODUCTION_ENTRY__: 'true'
		},
		entrypoints: ['src/index.ts'],
		naming: 'production.[ext]'
	});
	if (!production.success) throw new AggregateError(production.logs);

	// Keep framework hydrators behind real browser chunks. The client runtime
	// dynamically imports each hydrator on first use, but bundling this entry
	// without splitting flattens those imports and leaves every optional peer
	// (`svelte`, `vue`, Angular, React) as a static import in client/index.js.
	// A React-only consumer would then need Svelte installed just to compile.
	console.log('Building split client runtime...');
	// `src/client/prefetch.ts` ships as its own `dist/client/prefetch.js`:
	// the raw-copied Svelte router (`dist/svelte/router/prefetchCache.ts`)
	// re-exports it by relative path at the user's build time, and it is the
	// public `@absolutejs/absolute/client/prefetch` subpath.
	// `src/client/navigation.ts` is the `client/navigation` subpath
	// (cross-framework document navigation).
	const clientRuntimeBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: [
			'src/client/index.ts',
			'src/client/navigation.ts',
			'src/client/prefetch.ts'
		],
		external: EXTERNALS,
		format: 'esm',
		naming: {
			chunk: 'client/chunks/[name]-[hash].[ext]',
			entry: '[dir]/[name].[ext]'
		},
		outdir: DIST,
		root: 'src',
		sourcemap: 'linked',
		splitting: true,
		target: 'browser'
	});

	if (!clientRuntimeBuild.success) {
		console.error('Split client runtime build failed:');
		for (const log of clientRuntimeBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building mobile shell modules...');
	const mobileShellBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: [
			'src/mobile/shellBootstrap.ts',
			'src/mobile/uiPrimitives.ts',
			'src/mobile/shellAuth.ts',
			'src/mobile/shellUpdate.ts',
			'src/mobile/shellExpoAuth.ts',
			'src/mobile/shellExpoSync.ts',
			'src/mobile/shellExpoDevices.ts',
			'src/mobile/shellSync.ts'
		],
		external: [
			'@absolutejs/auth/*',
			'@absolutejs/devices',
			'@absolutejs/devices-capacitor',
			'@absolutejs/devices-expo/*',
			'@absolutejs/devices/runtime',
			'@absolutejs/devices/web',
			'@absolutejs/sync/*',
			'@absolutejs/sync-expo/*',
			'@absolutejs/sync-capacitor',
			'@capacitor/*',
			'@capacitor-community/sqlite'
		],
		outdir: join(DIST, 'mobile'),
		target: 'browser'
	});

	if (!mobileShellBuild.success) {
		console.error('Mobile shell module build failed:');
		for (const log of mobileShellBuild.logs) console.error(log);
		process.exit(1);
	}
	const missingMobileShell = (
		await Promise.all(
			[
				'shellBootstrap.js',
				'uiPrimitives.js',
				'shellAuth.js',
				'shellUpdate.js',
				'shellExpoAuth.js',
				'shellExpoSync.js',
				'shellExpoDevices.js',
				'shellSync.js'
			].map(async (name) => ({
				exists: await Bun.file(join(DIST, 'mobile', name)).exists(),
				name
			}))
		)
	).find(({ exists }) => !exists);
	if (missingMobileShell)
		throw new Error(
			`Mobile shell build did not emit ${missingMobileShell.name}.`
		);

	console.log('Building image client (browser target)...');
	const imageBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/utils/imageClient.ts'],
		outdir: join(DIST, 'image-client'),
		target: 'browser'
	});

	if (!imageBuild.success) {
		console.error('Image client build failed:');
		for (const log of imageBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building React components (browser target)...');
	const reactBrowserBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/react/components/browser/index.ts'],
		external: [
			'react',
			'react-dom',
			'react/jsx-runtime',
			'react/jsx-dev-runtime'
		],
		jsx: { development: false },
		outdir: join(DIST, 'react', 'components', 'browser'),
		root: 'src/react/components/browser',
		target: 'browser'
	});

	if (!reactBrowserBuild.success) {
		console.error('React browser build failed:');
		for (const log of reactBrowserBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building CLI...');
	// The config server is built as a separate bundle below (it carries React
	// for SSR). The CLI imports it via a runtime-resolved specifier, so the
	// bundler leaves it out of this lean main chunk automatically.
	// `splitting: true` + the command modules being dynamically imported in
	// `src/cli/index.ts` keeps the entry down to a few KB: `absolute dev`
	// parses the dev command's chunk and nothing of eslint/prettier/
	// workspace/generate/…, which used to be ~1.9 MB of bundle parsed on
	// every invocation. Chunks deliberately land in `dist/cli/` itself, not
	// a subdirectory: several CLI modules resolve sibling assets through
	// `import.meta.dir` (for example `../dev/serverBootstrap.js`), and that
	// only stays correct while chunks share the entry's directory.
	const cliBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/cli/index.ts', 'src/cli/elysiaGraph.ts'],
		external: EXTERNALS,
		naming: { chunk: '[name]-[hash].[ext]', entry: '[name].[ext]' },
		outdir: join(DIST, 'cli'),
		splitting: true,
		target: 'bun'
	});

	if (!cliBuild.success) {
		console.error('CLI build failed:');
		for (const log of cliBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building remote Mac agent...');
	const remoteMacAgentBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/mobile/remoteMacAgentEntry.ts'],
		minify: true,
		outdir: join(DIST, 'mobile'),
		target: 'bun'
	});
	if (!remoteMacAgentBuild.success) {
		console.error('Remote Mac agent build failed:');
		for (const log of remoteMacAgentBuild.logs) console.error(log);
		process.exit(1);
	}

	// Build worker pool entry (`src/build/workerPool.ts`). Resolved at
	// runtime as `dist/build/buildWorker.js` in the published package —
	// keep the output path in step with `resolveBuildWorkerEntry`.
	console.log('Building build worker...');
	const buildWorkerBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/build/buildWorker.ts'],
		external: EXTERNALS,
		outdir: join(DIST, 'build'),
		target: 'bun'
	});
	if (!buildWorkerBuild.success) {
		console.error('Build worker build failed:');
		for (const log of buildWorkerBuild.logs) console.error(log);
		process.exit(1);
	}

	// Import-cost diagnostic (`ABSOLUTE_DEV_IMPORT_COST=1`), two entries:
	// the preload the dev child registers its `onLoad` recorder from, and the
	// report, which is imported lazily after boot so neither it nor its
	// `typescript` dependency is parsed on a normal dev boot.
	console.log('Building import-cost diagnostic...');
	const importCostBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: [
			'src/dev/importCostPreload.ts',
			'src/dev/importCostReport.ts'
		],
		external: EXTERNALS,
		outdir: join(DIST, 'dev'),
		target: 'bun'
	});
	if (!importCostBuild.success) {
		console.error('Import-cost diagnostic build failed:');
		for (const log of importCostBuild.logs) console.error(log);
		process.exit(1);
	}

	console.log('Building dev server bootstrap...');
	const serverBootstrapBuild = await Bun.build({
		define: RUNTIME_NODE_ENV_DEFINE,
		entrypoints: ['src/dev/serverBootstrap.ts'],
		// The asset plugin it installs loads the framework compilers (an
		// MDX file or an SVG component); they resolve from the project.
		external: EXTERNALS,
		outdir: join(DIST, 'dev'),
		target: 'bun'
	});
	if (!serverBootstrapBuild.success) {
		console.error('Dev server bootstrap build failed:');
		for (const log of serverBootstrapBuild.logs) console.error(log);
		process.exit(1);
	}

	await buildConfig();

	console.log('Generating type declarations...');
	// tsc emits .d.ts files even when reporting type errors (noEmitOnError defaults
	// to false). Don't let pre-existing type errors halt the rest of the build —
	// log them and continue so static assets and SFC declarations still copy over.
	try {
		await $`tsc --emitDeclarationOnly --project tsconfig.build.json`;
	} catch {
		console.warn(
			'tsc reported type errors; continuing with emitted .d.ts files'
		);
	}

	console.log('Copying static assets...');

	await copyPublishedDevClientSources();

	await mkdir(join(DIST, 'svelte', 'components'), { recursive: true });
	const svelteFiles = await readdir('src/svelte/components');
	await runSequentially(
		svelteFiles.filter((entry) => entry.endsWith('.svelte')),
		(file) =>
			cp(
				join('src', 'svelte', 'components', file),
				join(DIST, 'svelte', 'components', file)
			)
	);
	// Head.svelte imports ../../utils/iconVersion. The components ship as
	// raw source and are compiled in the consumer's build, so that module
	// must exist at that path in dist/ (it has no imports of its own).
	await mkdir(join(DIST, 'utils'), { recursive: true });
	await cp(
		join('src', 'utils', 'iconVersion.ts'),
		join(DIST, 'utils', 'iconVersion.ts')
	);
	/* Head.svelte also imports ../../utils/scriptAttributes for its
	 * `scripts` prop, and that module imports ../client/scriptMarker. Both
	 * ship as source for the same reason iconVersion does: the component is
	 * compiled in the consumer's build, so every path it names has to exist
	 * under dist/. Miss either one and the published component fails to
	 * resolve in a project while building fine here. */
	await cp(
		join('src', 'utils', 'scriptAttributes.ts'),
		join(DIST, 'utils', 'scriptAttributes.ts')
	);
	/* The Svelte router's Link.svelte, Router.svelte, navigation.ts and
	 * pushState.ts import ../../utils/linkBasePath (the app's basePath on
	 * links and routes). It has no imports of its own. */
	await cp(
		join('src', 'utils', 'linkBasePath.ts'),
		join(DIST, 'utils', 'linkBasePath.ts')
	);
	/* The Svelte CsrfField.svelte imports ../../utils/csrfTokenRef, which
	 * has no imports of its own either. */
	await cp(
		join('src', 'utils', 'csrfTokenRef.ts'),
		join(DIST, 'utils', 'csrfTokenRef.ts')
	);
	await mkdir(join(DIST, 'client'), { recursive: true });
	await cp(
		join('src', 'client', 'refreshInPlace.ts'),
		join(DIST, 'client', 'refreshInPlace.ts')
	);
	await cp(
		join('src', 'client', 'scriptMarker.ts'),
		join(DIST, 'client', 'scriptMarker.ts')
	);
	/* Script.svelte imports ../../client/scriptLoader (which imports the
	 * scriptAttributes and scriptMarker copied above),
	 * ../../utils/cspNonceRef and ../../utils/scriptHydrationRef. None
	 * imports anything else but types. */
	await runSequentially(
		[
			join('client', 'scriptLoader.ts'),
			join('utils', 'cspNonceRef.ts'),
			join('utils', 'scriptHydrationRef.ts')
		],
		(file) => cp(join('src', file), join(DIST, file))
	);
	/* refreshInPlace.ts imports ./hydrateRegions, which imports
	 * ../core/hydrateRegion (no imports of its own): the dev client loads
	 * them from dist/ as source too. */
	await cp(
		join('src', 'client', 'hydrateRegions.ts'),
		join(DIST, 'client', 'hydrateRegions.ts')
	);
	/* Island.svelte imports ../../core/islandHydrateMode for the hydrate
	 * strategy's markup form. Same arrangement again: the component ships
	 * as source, so every path it names has to exist under dist/. That
	 * module imports nothing but its types, which is what makes copying it
	 * enough. */
	await mkdir(join(DIST, 'core'), { recursive: true });
	await cp(
		join('src', 'core', 'islandHydrateMode.ts'),
		join(DIST, 'core', 'islandHydrateMode.ts')
	);
	await cp(
		join('src', 'core', 'hydrateRegion.ts'),
		join(DIST, 'core', 'hydrateRegion.ts')
	);
	await copyPublishedSvelteRouterSources();
	await mkdir(join(DIST, 'vue', 'components'), { recursive: true });
	const vueFiles = await readdir('src/vue/components');
	await runSequentially(
		vueFiles.filter((entry) => entry.endsWith('.vue')),
		(file) =>
			cp(
				join('src', 'vue', 'components', file),
				join(DIST, 'vue', 'components', file)
			)
	);

	// Vendor the self-hosted htmx runtime so `absolute add htmx` / `absolute htmx`
	// can place it offline (resolved via import.meta.dir in both src and dist).
	await mkdir(join(DIST, 'cli', 'htmx'), { recursive: true });
	await cp(
		join('src', 'cli', 'htmx', 'htmx.min.js'),
		join(DIST, 'cli', 'htmx', 'htmx.min.js')
	);

	// Generate .d.ts files for SFC components so consumers get type safety
	console.log('Generating SFC type declarations...');
	await generateSfcDeclarations();

	console.log('Fixing Svelte entry points...');
	await fixSvelteEntryPoints();

	console.log('Unescaping Angular entry points...');
	await unescapeAngularEntryPoints();

	// Compile Angular components with partial compilation (ɵɵngDeclareComponent)
	// so they work in both AOT (via linker) and JIT (via runtime fallback)
	console.log('Compiling Angular components (partial)...');
	await compileAngularComponentsPartial();

	console.log('Verifying exports...');
	await verifyExports();
	await verifyProductionRuntime();

	console.log('Verifying published dev client imports...');
	await verifyPublishedDevClientImports();

	console.log('Build complete.');
};

const rewritePublishedDevClientSource = (
	content: string,
	relativePath: string
) => {
	const normalized = content
		.replaceAll('../.././../../types/', '../../../../types/')
		.replace(
			/((?:\.\.\/)+)types\/(client|globals|vue)/g,
			(_match, parents: string, target: string) => {
				const trimmed = parents.replace(/^\.\.\//, '');

				return `${trimmed}types/${target}`;
			}
		);

	const dir =
		dirname(relativePath) === '.'
			? ''
			: dirname(relativePath).replaceAll('\\', '/');
	const nestedDepth = dir ? dir.split('/').length : 0;
	const globalsPath = `${'../'.repeat(nestedDepth + 2)}types/globals`;
	const header = `import type {} from '${globalsPath}';\n`;

	return normalized.startsWith(header)
		? normalized
		: `${header}${normalized}`;
};

const copyPublishedDevClientEntry = async (
	entry: string,
	sourcePath: string,
	targetPath: string,
	relativePath: string
) => {
	const entryStat = await stat(sourcePath);
	if (entryStat.isDirectory()) {
		await copyPublishedDevClientDirectory(
			sourcePath,
			targetPath,
			relativePath
		);

		return;
	}

	if (!entry.endsWith('.ts')) {
		await cp(sourcePath, targetPath);

		return;
	}

	const sourceText = await readFile(sourcePath, 'utf8');
	const rewritten = rewritePublishedDevClientSource(sourceText, relativePath);
	await writeFile(targetPath, rewritten);
};

const copyPublishedDevClientDirectory = async (
	sourceDir: string,
	targetDir: string,
	relativeDir = ''
) => {
	await mkdir(targetDir, { recursive: true });
	const entries = await readdir(sourceDir);
	await runSequentially(entries, async (entry) => {
		const sourcePath = join(sourceDir, entry);
		const targetPath = join(targetDir, entry);
		const relativePath = relativeDir ? join(relativeDir, entry) : entry;
		await copyPublishedDevClientEntry(
			entry,
			sourcePath,
			targetPath,
			relativePath
		);
	});
};

const fixSvelteEntryPoint = async (entryPath: string) => {
	const source = await readFile(entryPath, 'utf8');
	const replacements: Array<[RegExp, string]> = [
		[
			/^var Island_default = ['"][^'"]+\.svelte['"];$/m,
			'import Island_default from "./components/Island.svelte";'
		],
		[
			/^var AwaitSlot_default = ['"][^'"]+\.svelte['"];$/m,
			'import AwaitSlot_default from "./components/AwaitSlot.svelte";'
		],
		[
			/^var StreamSlot_default = ['"][^'"]+\.svelte['"];$/m,
			'import StreamSlot_default from "./components/StreamSlot.svelte";'
		]
	];

	let nextSource = source;
	let changed = false;
	for (const [pattern, replacement] of replacements) {
		if (!pattern.test(nextSource)) continue;
		nextSource = nextSource.replace(pattern, replacement);
		changed = true;
	}

	if (!changed) return;

	await writeFile(entryPath, nextSource);
};

const fixSvelteEntryPoints = async () => {
	await fixSvelteEntryPoint(join(DIST, 'svelte', 'index.js'));
	await fixSvelteEntryPoint(join(DIST, 'svelte', 'browser.js'));
};

/* Bun writes `ɵ` (U+0275) as `\u{275}`, in names as well as strings. The
 * browser `Island` ships partial declarations (`ɵɵngDeclareComponent`),
 * and an app's Angular linker decides whether a file needs linking by
 * looking for those names as text (`needsLinking`): escaped, the file was
 * skipped, `Island` reached the browser unlinked, and Angular compiled it
 * there with `new Function`, which a strict CSP refuses. The escape means
 * the same character, so writing it back changes nothing else. */
const ESCAPED_THETA = /(?<!\\)\\u\{275\}/g;

const unescapeAngularEntryPoints = async () => {
	await runSequentially(
		['browser.js', 'index.js', 'server.js'],
		async (name) => {
			const path = join(DIST, 'angular', name);
			const source = await Bun.file(path).text();
			await writeFile(path, source.replace(ESCAPED_THETA, '\u0275'));
		}
	);
	const browser = await Bun.file(join(DIST, 'angular', 'browser.js')).text();
	const declarations = ['ngDeclareComponent', 'ngDeclareInjectable'];
	const missing = declarations.filter(
		(name) => !browser.includes(`\u0275\u0275${name}`)
	);
	if (missing.length > 0) {
		console.error(
			`dist/angular/browser.js has no ${missing.join(' or ')} an Angular linker can find: Island or IslandStore would be compiled in the browser, which a strict CSP refuses.`
		);
		process.exit(1);
	}
};

const PUBLISHED_AMBIENT_TYPE_FILES = [
	'asset-module-shim.d.ts',
	'globals.d.ts',
	'style-module-shim.d.ts'
];

const SVELTE_ROUTER_PUBLIC_TYPE_FILES = ['svelteRouter.ts'];

// The router's rune modules (`<name>.svelte.ts`), shipped compiled as
// `<name>.js`. Every one must be listed: an import of `./<name>.svelte`
// left as written resolves to nothing in dist.
const SVELTE_ROUTER_RUNE_MODULES = ['page', 'routeData'];

const rewriteSvelteRouterSource = (content: string) =>
	// Two mechanical rewrites:
	// 1. types/ path depth differs between src layout (3 ups) and dist
	//    layout (2 ups, since dist/types/ sits closer to dist/svelte/).
	// 2. The source `page.svelte.ts` rune module is compiled and shipped
	//    as `page.js` in dist. compileSvelte's resolver matches anything
	//    ending in `.svelte`, `.svelte.ts`, or `.svelte.js`, which would
	//    cause my pre-compiled JS to be re-fed through Svelte. Renaming
	//    the output to plain `.js` and rewriting the import path keeps
	//    user-side compileSvelte from re-touching it.
	SVELTE_ROUTER_RUNE_MODULES.reduce(
		(text, name) =>
			text
				.replaceAll(`from './${name}.svelte'`, `from './${name}.js'`)
				.replaceAll(`from "./${name}.svelte"`, `from "./${name}.js"`),
		content.replaceAll('../../../types/', '../../types/')
	);

const copyPublishedSvelteRouterSources = async () => {
	const sourceDir = join('src', 'svelte', 'router');
	const targetDir = join(DIST, 'svelte', 'router');
	await mkdir(targetDir, { recursive: true });

	// Svelte 5 rune modules (`*.svelte.ts`) need preprocessing by Svelte's
	// compiler — Bun's native TS handler doesn't recognise $state /
	// $derived. Pre-compile them here so consumers see plain JS that
	// boots the rune runtime correctly.
	const { compileModule } = await import('svelte/compiler');

	const entries = await readdir(sourceDir);
	await runSequentially(entries, async (entry) => {
		const sourcePath = join(sourceDir, entry);
		const targetPath = join(targetDir, entry);

		if (entry.endsWith('.svelte')) {
			// Same rewrite the .ts files get: `./page.svelte` →
			// `./page.js` so the component's compiled-by-user output
			// imports the pre-compiled rune module instead of looking
			// for a non-existent `.svelte` file in dist.
			const sourceText = await readFile(sourcePath, 'utf8');
			await writeFile(targetPath, rewriteSvelteRouterSource(sourceText));

			return;
		}

		if (entry.endsWith('.svelte.d.ts')) {
			const sourceText = await readFile(sourcePath, 'utf8');
			await writeFile(targetPath, rewriteSvelteRouterSource(sourceText));

			return;
		}

		if (entry.endsWith('.svelte.ts')) {
			// Compile the rune module to plain JS. Svelte's compileModule
			// runs an Acorn parse that doesn't understand TS — strip types
			// with Bun.Transpiler first, then hand the JS to Svelte for
			// rune lowering. Output as `.svelte.js` so Bun's resolver
			// picks the compiled file when source code imports
			// `./page.svelte`.
			const sourceText = await readFile(sourcePath, 'utf8');
			const rewritten = rewriteSvelteRouterSource(sourceText);
			const transpiler = new Bun.Transpiler({ loader: 'ts' });
			const stripped = transpiler.transformSync(rewritten);
			const compiled = compileModule(stripped, {
				dev: false,
				filename: entry,
				generate: 'client'
			});
			const compiledPath = targetPath.replace(/\.svelte\.ts$/, '.js');
			await writeFile(compiledPath, compiled.js.code);

			// Mirror the tsc-emitted `.d.ts` next to the compiled JS so
			// TypeScript can resolve types from `./page.js` imports.
			const tscDtsPath = join(
				DIST,
				'src',
				'svelte',
				'router',
				entry.replace(/\.svelte\.ts$/, '.svelte.d.ts')
			);
			const dtsTargetPath = compiledPath.replace(/\.js$/, '.d.ts');
			try {
				const dtsText = await readFile(tscDtsPath, 'utf8');
				await writeFile(
					dtsTargetPath,
					rewriteSvelteRouterSource(dtsText)
				);
			} catch {
				// tsc didn't emit one (likely a previous failure) — skip
				// rather than break the whole build. Consumers without
				// TypeScript still work; svelte-check will surface the
				// missing-types error to anyone who needs it.
			}

			return;
		}

		if (entry.endsWith('.ts')) {
			const sourceText = await readFile(sourcePath, 'utf8');
			await writeFile(targetPath, rewriteSvelteRouterSource(sourceText));
		}
	});

	// Public router types live in types/ at the source layout but need to
	// be available alongside the other ambient types under dist/types/ so
	// the rewritten relative imports inside dist/svelte/router/ resolve.
	await mkdir(join(DIST, 'types'), { recursive: true });
	await runSequentially(SVELTE_ROUTER_PUBLIC_TYPE_FILES, (file) =>
		cp(join('types', file), join(DIST, 'types', file))
	);
};

const copyPublishedDevClientSources = async () => {
	await mkdir(join(DIST, 'dev'), { recursive: true });
	await copyPublishedDevClientDirectory(
		join('src', 'dev', 'client'),
		join(DIST, 'dev', 'client')
	);
	await mkdir(join(DIST, 'types'), { recursive: true });
	await runSequentially(PUBLISHED_AMBIENT_TYPE_FILES, (file) =>
		cp(join('types', file), join(DIST, 'types', file))
	);
	// Ship `src/angular/hmrPreserveCore.ts` as raw TS so the dev client
	// (which is also shipped raw and resolved at user-app build time) can
	// import it via `../../../angular/hmrPreserveCore`. The angular
	// submodule's *bundled* output (`dist/angular/index.js`) inlines the
	// same source, so user code that imports `@absolutejs/absolute/angular`
	// gets the bundled version. The two consumers share state via
	// `globalThis`, so the duplication on disk doesn't cause divergence.
	// Plain `cp` without rewriting because this file references no
	// ambient globals or rewrite-targeted paths.
	await mkdir(join(DIST, 'angular'), { recursive: true });
	await cp(
		join('src', 'angular', 'hmrPreserveCore.ts'),
		join(DIST, 'angular', 'hmrPreserveCore.ts')
	);
	// The dev server bundles the mobile preview bridge on demand (served at
	// `/__absolute/mobile-preview-client.js` for mobile-configured projects,
	// see `src/mobile/mobilePreviewClientBundle.ts`), so the raw source ships
	// beside the mobile shell bundles as that build's entrypoint. It imports
	// only published `@absolutejs/*` packages and touches `globalThis`
	// through `Reflect`, so it needs neither the ambient-globals header nor
	// path rewriting.
	await mkdir(join(DIST, 'mobile'), { recursive: true });
	await cp(
		join('src', 'mobile', 'mobilePreviewClient.ts'),
		join(DIST, 'mobile', 'mobilePreviewClient.ts')
	);
};

const RAW_SOURCE_RESOLUTIONS = [
	'',
	'.ts',
	'.tsx',
	'.d.ts',
	'.js',
	'/index.ts',
	'/index.js'
];

const listRawSources = async (directory: string): Promise<string[]> => {
	const entries = await readdir(directory, { withFileTypes: true });
	const nested = await Promise.all(
		entries.map(async (entry) => {
			const entryPath = join(directory, entry.name);
			if (entry.isDirectory()) return listRawSources(entryPath);

			return entry.name.endsWith('.ts') || entry.name.endsWith('.svelte')
				? [entryPath]
				: [];
		})
	);

	return nested.flat();
};

const rawSourceResolves = async (base: string) => {
	const candidates = await Promise.all(
		RAW_SOURCE_RESOLUTIONS.map((suffix) =>
			stat(`${base}${suffix}`)
				.then((info) => info.isFile())
				.catch(() => false)
		)
	);

	return candidates.some(Boolean);
};

/**
 * The dev client, the Svelte router and the Svelte components ship as raw
 * source that the user's app resolves at its own build time, so every
 * relative import must point at a file that is also in `dist`. A missing
 * one fails the user's build (seen as "Could not resolve" from
 * `hmrClient.ts`, and once from the router's `Link.svelte`), not ours — so
 * check here.
 */
/* Bun's own import scanner, not a pattern: a pattern also matched an
 * `import('./Page.svelte')` written in a comment or an error message. A
 * Svelte file's imports are in its <script> blocks. Type-only imports are
 * left out, as they are erased before anything resolves them. */
const importScanner = new Bun.Transpiler({ loader: 'ts' });
/* A component's own <script> blocks open at the start of a line; one
 * written inside its markup (JsonLd's `{@html '<script…>'}`) is content. */
const SVELTE_SCRIPT_PATTERN = /^<script\b[^>]*>([\s\S]*?)^<\/script>/gm;

const relativeImportsOf = (file: string, content: string) => {
	// Declarations only describe types; nothing resolves their imports.
	if (file.endsWith('.d.ts')) return [];
	const code = file.endsWith('.svelte')
		? [...content.matchAll(SVELTE_SCRIPT_PATTERN)]
				.map((match) => match[1] ?? '')
				.join('\n')
		: content;

	return importScanner
		.scanImports(code)
		.map((entry) => entry.path)
		.filter((path) => path.startsWith('.'));
};

const PUBLISHED_RAW_SOURCE_DIRECTORIES = [
	join('dev', 'client'),
	join('svelte', 'router'),
	join('svelte', 'components')
];

const verifyPublishedDevClientImports = async () => {
	const sources = (
		await Promise.all(
			PUBLISHED_RAW_SOURCE_DIRECTORIES.map((directory) =>
				listRawSources(join(DIST, directory))
			)
		)
	).flat();
	const missing: string[] = [];
	await runSequentially(sources, async (file) => {
		const targets = relativeImportsOf(file, await readFile(file, 'utf8'));
		await runSequentially(targets, async (target) => {
			if (!(await rawSourceResolves(join(dirname(file), target))))
				missing.push(`${file} → ${target}`);
		});
	});

	if (missing.length > 0) {
		console.error(
			'\nPublished raw source verification failed! Unresolvable imports:'
		);
		for (const msg of missing) console.error(`  ${msg}`);
		throw new Error('Published raw sources have unresolvable imports');
	}
};

const buildSvelteDts = (name: string, propsType: string | undefined) => {
	if (propsType === 'ImageProps') {
		return `import type { ImageProps } from '../../types/image';\nimport { SvelteComponent } from 'svelte';\ndeclare const __propDef: { props: ImageProps };\ntype Props = typeof __propDef.props;\nexport default class ${name} extends SvelteComponent<Props> {}\n`;
	}
	if (propsType) {
		// From the barrel, which exports every public type: the props
		// type of a component lives in whichever module defines it, and
		// naming the wrong one made it resolve to nothing (`any`).
		return `import type { ${propsType} } from '../../types/index';\nimport { SvelteComponent } from 'svelte';\ndeclare const __propDef: { props: ${propsType} };\ntype Props = typeof __propDef.props;\nexport default class ${name} extends SvelteComponent<Props> {}\n`;
	}

	return `import { SvelteComponent } from 'svelte';\nexport default class ${name} extends SvelteComponent {}\n`;
};

const buildVueDts = (name: string, hasImageProps: boolean) => {
	if (name === 'Image' || hasImageProps) {
		return `import type { ImageProps } from '../../types/image';\nimport { DefineComponent } from 'vue';\ndeclare const _default: DefineComponent<ImageProps>;\nexport default _default;\n`;
	}

	return `import { DefineComponent } from 'vue';\ndeclare const _default: DefineComponent;\nexport default _default;\n`;
};

const generateSfcDeclarations = async () => {
	// Svelte component declarations
	const svelteComponentDir = join(DIST, 'svelte', 'components');
	const svelteFiles = await readdir(svelteComponentDir);
	await runSequentially(
		svelteFiles.filter((entry) => entry.endsWith('.svelte')),
		async (file) => {
			const content = await Bun.file(
				join(svelteComponentDir, file)
			).text();
			const propsMatch = content.match(/\}:\s*(\w+)\s*=\s*\$props\(\)/);
			const propsType = propsMatch?.[1];
			const name = file.replace(/\.svelte$/, '');

			const dts = buildSvelteDts(name, propsType);
			await writeFile(join(svelteComponentDir, `${file}.d.ts`), dts);
		}
	);

	// Vue component declarations
	const vueComponentDir = join(DIST, 'vue', 'components');
	const vueFiles = await readdir(vueComponentDir);
	await runSequentially(
		vueFiles.filter((entry) => entry.endsWith('.vue')),
		async (file) => {
			const content = await Bun.file(join(vueComponentDir, file)).text();
			const name = file.replace(/\.vue$/, '');

			// Check if it uses defineProps<ImageProps> or inline props
			const hasImageProps =
				content.includes('ImageProps') ||
				content.includes('defineProps<{');
			const dts = buildVueDts(name, hasImageProps);
			await writeFile(join(vueComponentDir, `${file}.d.ts`), dts);
		}
	);
};

const addJsExtensions = (content: string) =>
	content.replace(
		/from\s+(['"])(\.\.?\/[^'"]+)(\1)/g,
		(match, quote, path) => {
			if (!path.match(/\.(js|ts|mjs|cjs)$/)) {
				return `from ${quote}${path}.js${quote}`;
			}

			return match;
		}
	);

const logAngularErrorsAndExit = (errors: ts.Diagnostic[]) => {
	console.error('Angular partial compilation errors:');
	for (const diag of errors)
		console.error(ts.flattenDiagnosticMessageText(diag.messageText, '\n'));
	process.exit(1);
};

const ROUTE_HREF_STAND_IN = './utils/routeHref';

const compileAngularComponentsPartial = async () => {
	const { readConfiguration, performCompilation, EmitFlags } = await import(
		'@angular/compiler-cli'
	);

	const finalDir = join(DIST, 'angular', 'components');
	const finalTypesDir = join(DIST, 'src', 'angular', 'components');
	await mkdir(finalDir, { recursive: true });
	await mkdir(finalTypesDir, { recursive: true });

	// Use a unique temp output dir outside dist/ so parallel build calls cannot
	// remove each other's Angular partial compilation workspace.
	const tmpDir = await mkdtemp('.angular-partial-tmp-');
	const removeTmpDir = removeOnExit(tmpDir);
	const outDir = join(tmpDir, 'out');
	const srcDir = join(tmpDir, 'src');
	try {
		await mkdir(outDir, { recursive: true });
		await mkdir(srcDir, { recursive: true });

		const srcFiles = await readdir('src/angular/components');
		await runSequentially(
			srcFiles.filter((entry) => entry.endsWith('.ts')),
			async (file) => {
				let content = await Bun.file(
					join('src', 'angular', 'components', file)
				).text();
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/utils\/imageProcessing['"]/g,
					'from $1@absolutejs/absolute/image$1'
				);
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/core\/streamingSlotRegistry['"]/g,
					'from $1./core/streamingSlotRegistry$1'
				);
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/utils\/csrfTokenRef['"]/g,
					'from $1./utils/csrfTokenRef$1'
				);
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/utils\/prefetchRef['"]/g,
					'from $1./utils/prefetchRef$1'
				);
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/utils\/linkBasePath['"]/g,
					'from $1./utils/linkBasePath$1'
				);
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/core\/streamingSlotRegistrar['"]/g,
					'from $1./core/streamingSlotRegistrar$1'
				);
				// `<absolute-script>` (script.component.ts).
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/(client\/scriptLoader|utils\/scriptAttributes|utils\/scriptHydrationRef|utils\/cspNonceRef)['"]/g,
					'from $1./$2$1'
				);
				/* `RouteHref` is the package's own type: apps narrow it by
				 * augmenting `@absolutejs/absolute`. The workspace cannot
				 * resolve `types/`, so it compiles against a stand-in, and
				 * the emitted declaration imports the real one from the
				 * package (writeEmittedArtifact). */
				content = content.replace(
					/from\s+(['"])\.\.\/\.\.\/\.\.\/types\/routeMap['"]/g,
					`from $1${ROUTE_HREF_STAND_IN}$1`
				);
				await Bun.write(join(srcDir, file), content);
			}
		);

		await mkdir(join(srcDir, 'core'), { recursive: true });
		await mkdir(join(srcDir, 'utils'), { recursive: true });
		await mkdir(join(srcDir, 'client'), { recursive: true });
		await cp(join('src', 'constants.ts'), join(srcDir, 'constants.ts'));
		await cp(
			join('src', 'core', 'streamingSlotRegistry.ts'),
			join(srcDir, 'core', 'streamingSlotRegistry.ts')
		);
		await cp(
			join('src', 'core', 'streamingSlotRegistrar.ts'),
			join(srcDir, 'core', 'streamingSlotRegistrar.ts')
		);
		await cp(
			join('src', 'utils', 'streamingSlots.ts'),
			join(srcDir, 'utils', 'streamingSlots.ts')
		);
		await cp(
			join('src', 'utils', 'escapeScriptContent.ts'),
			join(srcDir, 'utils', 'escapeScriptContent.ts')
		);
		await cp(
			join('src', 'utils', 'runtimeMode.ts'),
			join(srcDir, 'utils', 'runtimeMode.ts')
		);
		await cp(
			join('src', 'utils', 'cspNonceRef.ts'),
			join(srcDir, 'utils', 'cspNonceRef.ts')
		);
		await cp(
			join('src', 'utils', 'csrfTokenRef.ts'),
			join(srcDir, 'utils', 'csrfTokenRef.ts')
		);
		await cp(
			join('src', 'utils', 'prefetchRef.ts'),
			join(srcDir, 'utils', 'prefetchRef.ts')
		);
		await cp(
			join('src', 'utils', 'linkBasePath.ts'),
			join(srcDir, 'utils', 'linkBasePath.ts')
		);
		await cp(
			join('src', 'client', 'streamSwap.ts'),
			join(srcDir, 'client', 'streamSwap.ts')
		);
		await runSequentially(
			[
				join('client', 'scriptLoader.ts'),
				join('client', 'scriptMarker.ts'),
				join('utils', 'scriptAttributes.ts'),
				join('utils', 'scriptHydrationRef.ts')
			],
			(file) => cp(join('src', file), join(srcDir, file))
		);
		await writeFile(
			join(srcDir, `${ROUTE_HREF_STAND_IN}.ts`),
			'export type RouteHref = string;\n'
		);

		const config = readConfiguration('./tsconfig.json');
		const tsOptions: ts.CompilerOptions = {
			declaration: true,
			emitDecoratorMetadata: true,
			experimentalDecorators: true,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			newLine: ts.NewLineKind.LineFeed,
			outDir,
			rootDir: resolve('.'),
			skipLibCheck: true,
			suppressOutputPathCheck: true,
			target: ts.ScriptTarget.ES2022
		};

		const options: AngularCompilerOptions & { compilationMode: 'partial' } =
			{
				...config.options,
				...tsOptions,
				compilationMode: 'partial' as const
			};

		const host = ts.createCompilerHost(tsOptions);

		// Capture only files emitted from our source dir (not external deps like imageClient)
		const emitted: Record<string, string> = {};
		const resolvedSrcInOut = resolve(
			outDir,
			relative(resolve('.'), resolve(srcDir))
		);
		host.writeFile = (fileName, text) => {
			const absFileName = resolve(fileName);
			if (!absFileName.startsWith(resolvedSrcInOut)) return;
			// POSIX separators, so the top-level check below also skips
			// subdirectory output on Windows.
			const rel = absFileName
				.substring(resolvedSrcInOut.length + 1)
				.replaceAll('\\', '/');
			emitted[rel] = text;
		};

		// Copy ambient global types into the temp tree so .ts files referencing
		// window.__ABS_* (and other globals declared in types/globals.d.ts) compile.
		const tmpTypesDir = join(tmpDir, 'types');
		await mkdir(tmpTypesDir, { recursive: true });
		await cp('types/globals.d.ts', join(tmpTypesDir, 'globals.d.ts'));
		// The script helpers' types, where their `../../types/script` lands.
		await cp('types/script.ts', join(tmpTypesDir, 'script.ts'));

		const rootNames = srcFiles
			.filter((entry) => entry.endsWith('.ts'))
			.map((entry) => resolve(srcDir, entry));
		rootNames.push(resolve(tmpTypesDir, 'globals.d.ts'));

		const { diagnostics } = performCompilation({
			emitFlags: EmitFlags.Default,
			host,
			options,
			rootNames
		});

		// Only fail the build on errors that originate from the angular component
		// sources we copied into the temp dir. Errors in transitively imported
		// files (svelte/vue type defs, etc.) are pre-existing and tolerated.
		const resolvedSrcDir = resolve(srcDir);
		const errors = diagnostics.filter(
			(diag: ts.Diagnostic) =>
				diag.category === ts.DiagnosticCategory.Error &&
				diag.file?.fileName?.startsWith(resolvedSrcDir)
		);
		if (errors.length > 0) logAngularErrorsAndExit(errors);
		// Errors from outside the copied sources are tolerated above, but a
		// program that emitted nothing has still failed: dist/angular/
		// components would publish empty and every Angular consumer would
		// lose Image, StreamSlot and the defer directives. A cross-directory
		// import added to this folder is enough to cause it.
		if (Object.keys(emitted).length === 0) {
			console.error(
				'Angular partial compilation emitted no files. A component in src/angular/components probably imports outside that directory, which cannot resolve in the temp workspace.'
			);
			process.exit(1);
		}

		// Copy emitted JS files to final dir, adding .js extensions to relative imports
		const resolveOutputDir = (fileName: string) => {
			if (fileName.endsWith('.js')) {
				return finalDir;
			}

			if (fileName.endsWith('.d.ts')) {
				return finalTypesDir;
			}

			return null;
		};
		const writeEmittedArtifact = async (
			fileName: string,
			content: string
		) => {
			const outputDir = resolveOutputDir(fileName);
			if (!outputDir) {
				return;
			}

			const processed = addJsExtensions(
				fileName.endsWith('.d.ts')
					? content.replaceAll(
							`'${ROUTE_HREF_STAND_IN}'`,
							"'@absolutejs/absolute'"
						)
					: content
			);
			await writeFile(join(outputDir, fileName), processed);
		};

		await runSequentially(
			Object.entries(emitted),
			async ([fileName, content]) => {
				if (fileName.includes('/')) return;
				await writeEmittedArtifact(fileName, content);
			}
		);

		// Bundle the unchanged helper sources in place. Only Angular's compiler
		// needs the temporary tree, whose random name leaks into Bun's comments.
		await Bun.build({
			define: RUNTIME_NODE_ENV_DEFINE,
			entrypoints: [
				resolve('src', 'core', 'streamingSlotRegistry.ts'),
				resolve('src', 'core', 'streamingSlotRegistrar.ts')
			],
			external: ['node:async_hooks'],
			format: 'esm',
			minify: false,
			outdir: resolve(finalDir, 'core'),
			sourcemap: false,
			target: 'bun'
		});

		// Same treatment for the helpers a component imports from
		// src/utils: the tsc pass skips every emitted file in a
		// subdirectory, so without this the published component would
		// import ./utils/… and find nothing there. Bundled for the
		// browser, because these ship inside the client.
		await Bun.build({
			define: RUNTIME_NODE_ENV_DEFINE,
			entrypoints: [
				resolve('src', 'utils', 'csrfTokenRef.ts'),
				resolve('src', 'utils', 'prefetchRef.ts'),
				resolve('src', 'utils', 'linkBasePath.ts'),
				resolve('src', 'utils', 'cspNonceRef.ts'),
				resolve('src', 'utils', 'scriptAttributes.ts'),
				resolve('src', 'utils', 'scriptHydrationRef.ts')
			],
			format: 'esm',
			minify: false,
			outdir: resolve(finalDir, 'utils'),
			sourcemap: false,
			target: 'browser'
		});
		await Bun.build({
			define: RUNTIME_NODE_ENV_DEFINE,
			entrypoints: [resolve('src', 'client', 'scriptLoader.ts')],
			format: 'esm',
			minify: false,
			outdir: resolve(finalDir, 'client'),
			sourcemap: false,
			target: 'browser'
		});
	} finally {
		removeTmpDir();
	}
};

const verifyProductionRuntime = async () => {
	const pkg = await Bun.file('package.json').json();
	const root = pkg.exports['.'];
	const normal = await Bun.file(root.import).text();
	const production = await Bun.file(root['absolute-production']).text();
	const scanner = new Bun.Transpiler({ loader: 'js' });
	const names = (source: string) =>
		scanner.scan(source).exports.sort().join('\n');
	if (names(normal) !== names(production))
		throw new Error(
			'Production runtime exports differ from the default entry'
		);
	if (!normal.includes('prepare dev runtime'))
		throw new Error(
			'Expected the default runtime to retain development builds'
		);
	for (const source of [
		production,
		await Bun.file(pkg.exports['./angular/server'].import).text(),
		await Bun.file(pkg.exports['./angular'].import).text()
	]) {
		if (
			source.includes('aot/perform-compilation') ||
			source.includes('vendor/angular-client')
		)
			throw new Error(
				'Angular build pipeline leaked into a server entry'
			);
	}
};

const verifyExports = async () => {
	const pkg = await Bun.file('package.json').json();
	const exports: Record<string, { import?: string; types?: string }> =
		pkg.exports ?? {};
	const missing: string[] = [];

	await runSequentially(Object.entries(exports), async ([key, value]) => {
		if (!value.import) return;
		const importPath = value.import.replace('./', '');
		const importFile = Bun.file(importPath);
		if (!(await importFile.exists()))
			missing.push(`${key} → ${value.import}`);
	});

	if (pkg.main) {
		const mainPath = pkg.main.replace('./', '');
		const mainFile = Bun.file(mainPath);
		if (!(await mainFile.exists())) missing.push(`main → ${pkg.main}`);
	}

	// Runtime-resolved entries that no `exports` key covers.
	await runSequentially(
		[
			join(DIST, 'build', 'buildWorker.js'),
			join(DIST, 'cli', 'elysiaGraph.js'),
			join(DIST, 'dev', 'importCostPreload.js'),
			join(DIST, 'dev', 'importCostReport.js'),
			join(DIST, 'dev', 'serverBootstrap.js')
		],
		async (entryPath) => {
			if (!(await Bun.file(entryPath).exists()))
				missing.push(`runtime entry → ${entryPath}`);
		}
	);

	if (missing.length > 0) {
		console.error('\nExport verification failed! Missing files:');
		for (const msg of missing) console.error(`  ${msg}`);
		process.exit(1);
	}
};

withBuildLock(build);
