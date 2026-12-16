import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { BunPlugin } from 'bun';

/* `import logo from './logo.png'` is the file's URL, in every framework
 * and on both sides: `/assets/logo-<hash>.png`, with the app's basePath.
 *
 * Bun's own file loader made it a path relative to the bundle that
 * imported it (`./logo-x.png` from one, `../../../logo-x.png` from
 * another), which a page only resolves by luck at the site's root, and
 * the server pass wrote the same file, so production static serving
 * listed it as server-only and never served it. Here the file is copied
 * once, by content, to `<build>/assets/`, and every bundle gets the same
 * absolute URL, so the server's markup and the hydrated markup agree.
 *
 * The prefix is read as the framework's links read it (utils/
 * linkBasePath.ts): in the browser from what the page's head left, on the
 * server from the process. Inlined, with no imports, so the module works
 * in any pass. */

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

export const ASSETS_DIRECTORY = 'assets';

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

/** The file's name in `<build>/assets/`: its own, with its content hash. */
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
export const emitAsset = (path: string, buildPath: string) => {
	const bytes = readFileSync(path);
	const assetName = hashedAssetName(path, bytes);
	const directory = join(buildPath, ASSETS_DIRECTORY);
	const target = join(directory, assetName);
	if (!existsSync(target)) {
		mkdirSync(directory, { recursive: true });
		copyFileSync(path, target);
	}

	return assetName;
};
export const hashedAssetName = (path: string, bytes: Uint8Array) => {
	const extension = extname(path);
	const name = basename(path, extension).replace(/[^\w.-]+/g, '-');
	const hash = Bun.hash(bytes).toString(36).slice(0, 8);

	return `${name}-${hash}${extension.toLowerCase()}`;
};
export const installAssetUrlRuntimePlugin = (buildPath: string) => {
	Bun.plugin(createAssetUrlPlugin(buildPath));
};
