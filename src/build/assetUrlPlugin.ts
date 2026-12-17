import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	resolve
} from 'node:path';
import type { BunPlugin } from 'bun';
import {
	MDX_IMPORT,
	MDX_MODULE,
	mdxFrameworkOf,
	mdxModule,
	mdxModulePath,
	mdxRuntimeModulePath,
	parseMdxModulePath
} from './mdxModule';
import type { SvgFramework } from './svgComponent';
import {
	parseSvgComponentPath,
	type SvgComponentDirectories,
	svgComponentFrameworkOf,
	svgComponentImporterError,
	svgComponentModule,
	svgComponentPath
} from './svgComponentModule';

/* `import logo from './logo.png'` is the file's URL, in every framework
 * and on both sides: `/_assets/logo-<hash>.png`, with the app's basePath.
 *
 * Bun's own file loader made it a path relative to the bundle that
 * imported it (`./logo-x.png` from one, `../../../logo-x.png` from
 * another), which a page only resolves by luck at the site's root, and
 * the server pass wrote the same file, so production static serving
 * listed it as server-only and never served it. Here the file is copied
 * once, by content, to `<build>/_assets/`, and every bundle gets the same
 * absolute URL, so the server's markup and the hydrated markup agree.
 *
 * The prefix is read as the framework's links read it (utils/
 * linkBasePath.ts): in the browser from what the page's head left, on the
 * server from the process. Inlined, with no imports, so the module works
 * in any pass.
 *
 * One copy per source file, its current content: an edited image replaces
 * its copy rather than adding one beside it, and a full build drops the
 * copies of files that are gone (pruneAssets). Which copy is whose is kept
 * in `asset-sources.json` in the build directory, never served
 * (core/serverOnlyStaticFiles.ts): it holds paths on disk.
 *
 * `./logo.svg?component` is the SVG as a component of the importing
 * file's framework instead (build/svgComponentModule.ts). */

type AssetSources = Record<string, string>;

const BASE_PATH_SOURCE = `const readBase = () => {
	if (typeof window !== 'undefined') {
		const base = Reflect.get(window, '__ABSOLUTE_BASE_PATH__');
		return typeof base === 'string' ? base : '';
	}
	const env = Reflect.get(Reflect.get(globalThis, 'process') ?? {}, 'env') ?? {};
	const raw = Reflect.get(env, 'ABSOLUTE_BASE_PATH');
	const trimmed = typeof raw === 'string' ? raw.trim().replace(/\\/+$/, '') : '';
	if (trimmed === '') return '';
	return trimmed.startsWith('/') ? trimmed : '/' + trimmed;
};`;

const registries = new Map<string, AssetSources>();

const RUNTIME_PLUGIN_FLAG = '__absoluteAssetUrlRuntimePlugin';

const isAssetSources = (value: unknown): value is AssetSources =>
	typeof value === 'object' &&
	value !== null &&
	!Array.isArray(value) &&
	Object.values(value).every((entry) => typeof entry === 'string');

/** The registry of which copy is each source's. */
export const ASSET_SOURCES_FILE = 'asset-sources.json';

/** The files an import makes a URL of. */
export const ASSET_URL_EXTENSIONS = [
	'avif',
	'bmp',
	'eot',
	'gif',
	'ico',
	'jpeg',
	'jpg',
	'mp3',
	'mp4',
	'ogg',
	'otf',
	'png',
	'svg',
	'ttf',
	'wasm',
	'wav',
	'webm',
	'webp',
	'woff',
	'woff2'
] as const;

export const ASSET_URL_FILTER = new RegExp(
	`\\.(?:${ASSET_URL_EXTENSIONS.join('|')})$`,
	'i'
);

const SVG_COMPONENT_IMPORT = /\.svg\?component$/i;
const SVG_COMPONENT_IMPORT_QUERY = /\?component$/i;
const SVG_COMPONENT_MODULE = /\.svg\?component=(?:angular|react|svelte|vue)$/i;

/* Not `assets/`: the build copies the app's own assets directory there
 * (core/build.ts), and pruning would take its files. */
export const ASSETS_DIRECTORY = '_assets';

const readSources = (buildPath: string) => {
	const cached = registries.get(buildPath);
	if (cached) return cached;
	let sources: AssetSources = {};
	try {
		const parsed: unknown = JSON.parse(
			readFileSync(join(buildPath, ASSET_SOURCES_FILE), 'utf-8')
		);
		if (isAssetSources(parsed)) sources = parsed;
	} catch {
		// none yet
	}
	registries.set(buildPath, sources);

	return sources;
};

const writeSources = (buildPath: string, sources: AssetSources) => {
	mkdirSync(buildPath, { recursive: true });
	writeFileSync(join(buildPath, ASSET_SOURCES_FILE), JSON.stringify(sources));
};

/* A copy no source claims any more. Two files with the same bytes share
 * one copy, so it goes only when the last of them moves on. */
const removeUnclaimed = (
	buildPath: string,
	sources: AssetSources,
	assetName: string
) => {
	if (Object.values(sources).includes(assetName)) return;
	rmSync(join(buildPath, ASSETS_DIRECTORY, assetName), { force: true });
};

/** The module an asset import loads: its URL. */
export const assetUrlModule = (assetName: string) => `${BASE_PATH_SOURCE}
export default readBase() + ${JSON.stringify(`/${ASSETS_DIRECTORY}/${assetName}`)};
`;

/* The directory an import is relative to. `Bun.resolveSync(path, dir)`
 * runs runtime plugins with the directory itself as the importer (the
 * backend import graph resolves that way), a build with the file. */
const importerDirectory = (importer: string) => {
	try {
		return statSync(importer).isDirectory() ? importer : dirname(importer);
	} catch {
		return dirname(importer);
	}
};

export const createAssetUrlPlugin = (
	buildPath: string,
	directories?: SvgComponentDirectories,
	/** For a build of one framework's files only: the framework of an
	 *  importer nothing else names. */
	onlyFramework?: SvgFramework
): BunPlugin => ({
	name: 'absolute-asset-url',
	setup(build) {
		/* A server pass, or a module Bun's runtime loads (no build config),
		 * gets the server's form of a Svelte component. `Bun.build` targets
		 * the browser unless told otherwise. */
		const config: unknown = Reflect.get(build, 'config');
		const target =
			typeof config === 'object' && config !== null
				? (Reflect.get(config, 'target') ?? 'browser')
				: 'bun';
		const server = target !== 'browser';
		const runtime = typeof config !== 'object' || config === null;
		build.onResolve({ filter: SVG_COMPONENT_IMPORT }, (args) => {
			const framework =
				svgComponentFrameworkOf(args.importer, directories) ??
				onlyFramework;
			if (!framework)
				throw svgComponentImporterError(args.importer, args.path);
			const spec = args.path.replace(SVG_COMPONENT_IMPORT_QUERY, '');
			const svgPath = isAbsolute(spec)
				? spec
				: resolve(importerDirectory(args.importer), spec);

			return { path: svgComponentPath(svgPath, framework) };
		});
		build.onLoad({ filter: SVG_COMPONENT_MODULE }, async (args) => {
			const parsed = parseSvgComponentPath(args.path);
			if (!parsed) return undefined;

			return {
				contents: await svgComponentModule(
					parsed.svgPath,
					parsed.framework,
					server
				),
				loader: 'js'
			};
		});
		/* An `.mdx` file is a component of its importer's framework
		 * (build/mdxModule.ts). */
		build.onResolve({ filter: MDX_IMPORT }, (args) => {
			// A dev module server URL (`/@src/…`) is the browser's to load.
			if (args.path.startsWith('/@')) return undefined;
			const file = isAbsolute(args.path)
				? args.path
				: resolve(importerDirectory(args.importer), args.path);
			const framework = mdxFrameworkOf(
				args.importer,
				file,
				directories,
				onlyFramework
			);

			return {
				path: runtime
					? mdxRuntimeModulePath(file, framework)
					: mdxModulePath(file, framework)
			};
		});
		build.onLoad({ filter: MDX_MODULE }, async (args) => {
			const parsed = parseMdxModulePath(args.path);
			if (!parsed) return undefined;

			return mdxModule(parsed.file, parsed.framework, server);
		});
		/* An entry point, which no importer resolved. */
		build.onLoad({ filter: MDX_IMPORT }, async (args) =>
			mdxModule(
				args.path,
				mdxFrameworkOf(
					args.path,
					args.path,
					directories,
					onlyFramework
				),
				server
			)
		);
		build.onLoad({ filter: ASSET_URL_FILTER }, (args) => ({
			contents: assetUrlModule(emitAsset(args.path, buildPath)),
			loader: 'js'
		}));
	}
});

/** Copies the file into `<build>/_assets/` (once) and returns its name. A
 *  previous copy of the same file, from before an edit, is removed. */
export const emitAsset = (path: string, buildPath: string) => {
	const bytes = readFileSync(path);
	const assetName = hashedAssetName(path, bytes);
	const directory = join(buildPath, ASSETS_DIRECTORY);
	const target = join(directory, assetName);
	if (!existsSync(target)) {
		mkdirSync(directory, { recursive: true });
		copyFileSync(path, target);
	}
	const sources = readSources(buildPath);
	const previous = sources[path];
	if (previous === assetName) return assetName;
	sources[path] = assetName;
	writeSources(buildPath, sources);
	if (previous !== undefined) removeUnclaimed(buildPath, sources, previous);

	return assetName;
};

/** The file's name in `<build>/_assets/`: its own, with its content hash. */
export const hashedAssetName = (path: string, bytes: Uint8Array) => {
	const extension = extname(path);
	const name = basename(path, extension).replace(/[^\w.-]+/g, '-');
	const hash = Bun.hash(bytes).toString(36).slice(0, 8);

	return `${name}-${hash}${extension.toLowerCase()}`;
};

/** The same, for modules Bun's runtime loads itself: the dev server's
 *  React pages, and production's island sources. */
export const installAssetUrlRuntimePlugin = (buildPath: string) => {
	// Once per process: the dev bootstrap and `prepare()` both ask.
	if (Reflect.get(globalThis, RUNTIME_PLUGIN_FLAG) === true) return;
	Reflect.set(globalThis, RUNTIME_PLUGIN_FLAG, true);
	Bun.plugin(createAssetUrlPlugin(buildPath));
};

/** After a full build: forgets files that no longer exist and removes
 *  every copy no source claims, including ones from before the registry. */
export const pruneAssets = (buildPath: string) => {
	const sources = readSources(buildPath);
	const gone = Object.keys(sources).filter((source) => !existsSync(source));
	gone.forEach((source) => {
		Reflect.deleteProperty(sources, source);
	});
	if (gone.length > 0) writeSources(buildPath, sources);
	const directory = join(buildPath, ASSETS_DIRECTORY);
	if (!existsSync(directory)) return;
	const claimed = new Set(Object.values(sources));
	readdirSync(directory)
		.filter((name) => !claimed.has(name))
		.forEach((name) => {
			rmSync(join(directory, name), { force: true });
		});
};
