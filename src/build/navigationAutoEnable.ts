/* `navigation: true` in absolute.config.ts — install the cross-framework
 * navigation layer from every hydration index, so an app does not call
 * `enableNavigation()` by hand on every page.
 *
 * The layer is opt-in per page by design (navigation plan §3: "call it
 * from every page that should take part"), and that is right for a page
 * that wants to stay out. It is the wrong default for an app that wants
 * all of them in: the call has to be repeated in every page component,
 * in a `useEffect` or an `onMount` or an `ngOnInit`, and forgetting it on
 * one page silently turns every link out of that page into a full
 * document load. Every test fixture written for this feature had to write
 * the call by hand, which is a fair signal.
 *
 * Set from the build config rather than threaded through four generator
 * signatures (`generateReactIndexFiles`, `compileSvelte`, `compileVue`,
 * `compileAngular`), each of which takes positional optionals already.
 * `build()` sets it on every run from the config it was given, so a
 * second build in the same process — a dev rebuild, or the next test —
 * overwrites it rather than inheriting it. Same shape as
 * `setSvelteVendorPaths` and `setCurrentIslandManifest`.
 *
 * A STATIC HTML or HTMX page has no hydration index to inject into, so
 * the build bundles the layer on its own to `NAVIGATION_SCRIPT_PATH` and
 * every static page gets a module script tag for it — the way the web
 * vitals reporter reaches those pages (build/vitals.ts). Before that, a
 * static page a visitor opened first had no supported way to load the
 * layer in a production app: `@absolutejs/absolute/client/navigation` is
 * a bare specifier a browser cannot resolve, and the build serves no copy
 * of it. A second copy of the layer is harmless — `enableNavigation()`
 * returns at once when one is installed (a `Symbol.for` key), whichever
 * bundle it came from — and the layer skips the tag when it swaps a static
 * page in (client/navigationScriptMarker.ts). */

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { NAVIGATION_SCRIPT_MARKER } from '../client/navigationScriptMarker';
import type { BuildConfig } from '../../types/build';

type NavigationSetting = BuildConfig['navigation'];

/** Where the build writes the static pages' copy of the layer, under the
 *  build directory, and the URL it is served at. Fixed rather than hashed,
 *  like the vitals reporter, so an incremental build that re-copies a page
 *  can tag it without the full build's output in hand. */
export const NAVIGATION_SCRIPT_PATH = '/__absolute/navigation.js';

let setting: NavigationSetting = false;

/* The options the config gave, written into the call. Only what JSON
 * can carry, which is everything the config key accepts: a function
 * such as `shouldIntercept` cannot cross from a config file into a
 * page's bundle, and a page that needs one calls `enableNavigation()`
 * itself — the first call wins. */
const optionsSource = () =>
	typeof setting === 'object' ? JSON.stringify(setting) : '';

const autoEnableSource = () => `
import { enableNavigation as __absoluteEnableNavigation__ } from '@absolutejs/absolute/client/navigation';
if (typeof window !== 'undefined') __absoluteEnableNavigation__(${optionsSource()});
`;

/** Adds the layer's script to a static HTML/HTMX page, once. */
export const injectNavigationScriptHtml = (html: string) => {
	const script = `<script type="module" src="${NAVIGATION_SCRIPT_PATH}" ${NAVIGATION_SCRIPT_MARKER}></script>`;
	if (html.includes(script)) return html;
	const closingHead = html.toLowerCase().indexOf('</head>');

	return closingHead >= 0
		? `${html.slice(0, closingHead)}${script}${html.slice(closingHead)}`
		: `${script}${html}`;
};
export const navigationAutoEnabled = () =>
	setting === true || typeof setting === 'object';
/** Called by `build()` from `config.navigation`. */
export const setNavigationAutoEnable = (value: NavigationSetting) => {
	setting = value ?? false;
};
export const withNavigationAutoEnable = (source: string) =>
	navigationAutoEnabled() ? `${source}\n${autoEnableSource()}` : source;

/* The layer's source, by path rather than by package name: a project's
 * build resolves `@absolutejs/absolute` from wherever it is installed, but
 * this module knows where it is itself. From `src/build` it is
 * `src/client/navigation.ts`; from the published package it is
 * `dist/client/navigation.js`, reached from a module at `dist/` or in
 * `dist/cli/`. */
const navigationModulePath = () =>
	[
		resolve(import.meta.dir, '../client/navigation.ts'),
		resolve(import.meta.dir, '../client/navigation.js'),
		resolve(import.meta.dir, './client/navigation.js')
	].find((candidate) => existsSync(candidate)) ??
	Bun.resolveSync('@absolutejs/absolute/client/navigation', import.meta.dir);

/** Bundles the layer for static pages to `NAVIGATION_SCRIPT_PATH`, calling
 *  `enableNavigation()` with the config's options. */
export const materializeNavigationScript = async ({
	buildPath,
	generatedRoot,
	isDev
}: {
	buildPath: string;
	generatedRoot: string;
	isDev: boolean;
}) => {
	const entry = join(generatedRoot, 'navigation', 'navigation.ts');
	await mkdir(join(generatedRoot, 'navigation'), { recursive: true });
	await writeFile(
		entry,
		`import { enableNavigation } from ${JSON.stringify(navigationModulePath().replace(/\\/gu, '/'))};
enableNavigation(${optionsSource()});
`
	);
	const outdir = join(buildPath, '__absolute');
	const outfile = join(buildPath, NAVIGATION_SCRIPT_PATH);
	await rm(outfile, { force: true });
	const result = await Bun.build({
		define: {
			'process.env.NODE_ENV': JSON.stringify(
				isDev ? 'development' : 'production'
			)
		},
		entrypoints: [entry],
		format: 'esm',
		minify: true,
		naming: { entry: 'navigation.js' },
		outdir,
		target: 'browser'
	});
	if (!result.success) {
		throw new AggregateError(
			result.logs,
			'Failed to build the AbsoluteJS navigation script for static pages.'
		);
	}
};
