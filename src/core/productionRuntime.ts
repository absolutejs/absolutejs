/*
 * What a production server needs from absolute.config.ts, written next to
 * the build so the server never imports the config at runtime.
 *
 * Importing the config in production evaluated it from source: the
 * framework's own unbundled package, and everything the config itself
 * imports. The AbsoluteJS docs site's config imported its sitemap routes,
 * which pulled in every docs page, its data and its highlighter, so each
 * boot held a second, unbundled copy of the whole site beside the server
 * bundle: 735 modules, about 70 MB of the server's memory and about 55 MB of
 * the `absolute start` controller's (2026-11-01). The build already knows
 * the resolved config; it writes the parts the runtime reads, and the
 * runtime reads them as JSON.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BuildConfig } from '../../types/build';
import { verifyComputeFiles } from './computeFiles';
import { withoutRevalidateToken } from './staticRuntimeOptions';

export const PRODUCTION_RUNTIME_FILE = 'absolute-runtime.json';
const PRODUCTION_RUNTIME_VERSION = 1;

/* The fields production `prepare()` and `absolute start --prebuilt` read,
 * besides the build directory, which is wherever this file is found.
 * Every one is plain data; `images.loader`, the only function among them,
 * is a client component option the server never calls, and JSON drops it. */
const RUNTIME_KEYS = [
	'angularDirectory',
	'assetsDirectory',
	/* `basePath` and `basePathShared` were missing, and the omission was
	 * invisible: `prepare()` copies them into `ABSOLUTE_BASE_PATH` /
	 * `ABSOLUTE_BASE_PATH_SHARED` (a few lines after it loads the config),
	 * and `getBasePath()` reads nothing else. In dev that config is
	 * absolute.config.ts, so a base path worked; in production it is this
	 * file, so the key was dropped and the prefix silently disappeared.
	 *
	 * Measured on the example app with `basePath: '/portal'`: the
	 * production build served pages with no import map and no prefixed
	 * module URLs, and the same build with `ABSOLUTE_BASE_PATH=/portal` in
	 * the environment served both. A subpath deployment configured the
	 * documented way therefore worked in dev and broke in production
	 * only. */
	'basePath',
	'basePathShared',
	'cluster',
	/* Read by the running server (compressionRef.ts). */
	'compression',
	/* Read by the running server (inlineStylesheets.ts). */
	'inlineStylesheets',
	'emberDirectory',
	/* Redirects, rewrites and headers are applied by the running server,
	 * so this list is where they have to be: left out, they would work
	 * under `absolute dev` and do nothing in production — the mistake
	 * `basePath`, `logging` and `shutdown` each made here. */
	'headers',
	'health',
	'htmlDirectory',
	'htmxDirectory',
	/* Read by the running server (i18nRoutingRef.ts), so it belongs
	 * here for the reason `logging` does. */
	'i18n',
	'images',
	'islands',
	/* Read by the running server: it mounts the live stream and gives
	 * pages their topics (livePages.ts). Left out, live pages worked in
	 * dev and did nothing in production. */
	'live',
	'logging',
	/* Served by the running server, so it belongs here for the reason
	 * `logging` does: left out, pages were Markdown in dev and not in
	 * production. */
	'markdown',
	'mobile',
	'openapi',
	'publicDirectory',
	'rateLimit',
	'reactDirectory',
	'redirects',
	/* The render budget is a production concern above all — a hung render
	 * in dev is a tab someone closes, in production it is a socket held
	 * until Bun reaps it silently. Leaving it out would be the same
	 * mistake `basePath`, `logging` and `shutdown` each made here. */
	'rendering',
	'rewrites',
	/* Graceful shutdown is a production concern, and this list is the
	 * production config: leaving it out would mean draining worked in dev
	 * and silently did nothing where it matters, which is exactly how
	 * `basePath` and `logging` were lost. */
	'shutdown',
	'static',
	'svelteDirectory',
	'telemetry',
	/* Paths, never contents: the certificate and key stay where the
	 * deployment keeps them and are read when the server starts. Left out
	 * of this list, `tls` would work from absolute.config.ts in a test
	 * and be dropped from the built config — the same way `basePath` was. */
	'tls',
	'trustProxy',
	'vitals',
	'vueDirectory'
] as const satisfies readonly (keyof BuildConfig)[];

export type ProductionRuntimeConfig = Pick<
	BuildConfig,
	(typeof RUNTIME_KEYS)[number]
> & {
	// Only the serializable part of `angular`: the server must load
	// zone.js before listening, and translate pages by locale.
	// `providers` is baked into page bundles.
	angular?: Pick<
		NonNullable<BuildConfig['angular']>,
		'changeDetection' | 'localize'
	>;
};

type ProductionRuntimeFile = {
	compute?: Record<string, string>;
	config: ProductionRuntimeConfig;
	version: number;
};

export const productionRuntimeConfigOf = (config: BuildConfig) => {
	const picked: Record<string, unknown> = {};
	for (const key of RUNTIME_KEYS)
		if (config[key] !== undefined) picked[key] = config[key];
	// A secret is not written into build output; the server takes it
	// from its environment (staticRuntimeOptions.ts).
	if (config.static) picked.static = withoutRevalidateToken(config.static);
	// zone.js loads before the server listens, and the server picks each
	// request's translated page copy by locale.
	const { changeDetection, localize } = config.angular ?? {};
	if (changeDetection || localize)
		picked.angular = {
			...(changeDetection ? { changeDetection } : {}),
			...(localize ? { localize } : {})
		};

	// Through JSON on the way out, so what is written is exactly what is read.
	const runtime: ProductionRuntimeConfig = JSON.parse(JSON.stringify(picked));

	return runtime;
};

export const writeProductionRuntime = (
	config: BuildConfig,
	buildDirectory: string,
	compute: Record<string, string> = {}
) => {
	const file: ProductionRuntimeFile = {
		...(Object.keys(compute).length ? { compute } : {}),
		config: productionRuntimeConfigOf(config),
		version: PRODUCTION_RUNTIME_VERSION
	};
	writeFileSync(
		join(buildDirectory, PRODUCTION_RUNTIME_FILE),
		`${JSON.stringify(file)}\n`
	);
};

const isRuntimeFile = (value: unknown): value is ProductionRuntimeFile =>
	typeof value === 'object' &&
	value !== null &&
	'version' in value &&
	value.version === PRODUCTION_RUNTIME_VERSION &&
	'config' in value &&
	typeof value.config === 'object' &&
	value.config !== null;

/** The build's runtime config, or null when this build has none (built by
 *  an older framework, or not through `absolute start`/`prepare`), in which
 *  case the caller loads absolute.config.ts as before. */
export const readProductionRuntime = (buildDirectory: string) => {
	const path = join(buildDirectory, PRODUCTION_RUNTIME_FILE);
	if (!existsSync(path)) return null;
	const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
	if (!isRuntimeFile(parsed)) return null;
	if (parsed.compute) verifyComputeFiles(buildDirectory, parsed.compute);
	// Where the build is now, not where it was written: a build can be
	// copied (a release artifact, a standalone executable's temp dir).
	const config: BuildConfig = { ...parsed.config, buildDirectory };

	return config;
};
