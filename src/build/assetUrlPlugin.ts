import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { BunPlugin } from 'bun';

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
 * (core/serverOnlyStaticFiles.ts): it holds paths on disk. */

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

export const createAssetUrlPlugin = (buildPath: string): BunPlugin => ({
	name: 'absolute-asset-url',
	setup(build) {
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
