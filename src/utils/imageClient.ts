/**
 * Client-safe image utilities — no node:fs, no Sharp, no Bun APIs.
 * These can be imported in both server and client (browser) contexts.
 */

import {
	IMAGE_DEFAULT_DEVICE_SIZES,
	IMAGE_DEFAULT_IMAGE_SIZES,
	IMAGE_DEFAULT_QUALITY
} from '../constants';

import type { ImageConfig, ImageLoader } from '../../types/image';

export type { ImageProps } from '../../types/image';

export const DEFAULT_DEVICE_SIZES = IMAGE_DEFAULT_DEVICE_SIZES;
export const DEFAULT_IMAGE_SIZES = IMAGE_DEFAULT_IMAGE_SIZES;
export const DEFAULT_QUALITY = IMAGE_DEFAULT_QUALITY;

export const OPTIMIZATION_ENDPOINT = '/_absolute/image';

/* An imported image (`import hero from './hero.jpg'`) is a path Bun wrote
 * relative to the importing chunk (`./hero-x1.jpg`, `../../hero-x1.jpg`),
 * while the file itself is emitted at the build root, where it is served.
 * The optimizer takes app paths, so a relative one names that root file. */
const bundledAssetPath = (src: string) =>
	/^\.\.?\//.test(src) ? `/${src.replace(/^(?:\.\.?\/)+/, '')}` : src;

export const buildOptimizedUrl = (
	src: string,
	width: number,
	quality: number,
	basePath = OPTIMIZATION_ENDPOINT
) =>
	`${basePath}?url=${encodeURIComponent(bundledAssetPath(src))}&w=${width}&q=${quality}`;

export const getAllSizes = (deviceSizes?: number[], imageSizes?: number[]) => {
	const device = deviceSizes ?? DEFAULT_DEVICE_SIZES;

	const image = imageSizes ?? DEFAULT_IMAGE_SIZES;

	return [...device, ...image].sort((left, right) => left - right);
};

/** Snap a target width UP to the nearest configured size */
const snapToSize = (target: number, sizes: number[]) => {
	for (const size of sizes) {
		if (size >= target) return size;
	}

	return sizes[sizes.length - 1] ?? target;
};

export const generateBlurSvg = (base64Thumbnail: string) => {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><filter id="b" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="20"/><feColorMatrix values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 100 -1"/></filter><image filter="url(#b)" x="0" y="0" width="100%" height="100%" href="${base64Thumbnail}"/></svg>`;

	const encoded = encodeURIComponent(svg);

	return `url("data:image/svg+xml,${encoded}")`;
};
/**
 * The candidates of an image's srcset. Called as the server's own
 * `generateSrcSet` is (`config`, then the image's `loader`), so a component
 * gets the same answer from either: Angular's browser build is pointed here
 * in place of the server module.
 */
export const generateSrcSet = (
	src: string,
	width: number | undefined,
	sizes: string | undefined,
	config?: Pick<
		ImageConfig,
		'deviceSizes' | 'imageSizes' | 'path' | 'quality'
	>,
	loader?: ImageLoader
) => {
	const quality = config?.quality ?? DEFAULT_QUALITY;
	const basePath = config?.path ?? OPTIMIZATION_ENDPOINT;
	/* Every candidate goes through the image's loader, as its src does, so
	 * a custom source is never mixed with the endpoint's URLs. */
	const urlFor = (sizeWidth: number) =>
		loader
			? loader({ quality, src, width: sizeWidth })
			: buildOptimizedUrl(src, sizeWidth, quality, basePath);

	if (sizes) {
		const allSizes = getAllSizes(config?.deviceSizes, config?.imageSizes);

		return allSizes
			.map((sizeWidth) => `${urlFor(sizeWidth)} ${sizeWidth}w`)
			.join(', ');
	}

	if (width) {
		const allSizes = getAllSizes(config?.deviceSizes, config?.imageSizes);

		const w1x = snapToSize(width, allSizes);

		const w2x = snapToSize(width * 2, allSizes);

		return `${urlFor(w1x)} 1x, ${urlFor(w2x)} 2x`;
	}

	const devSizes = config?.deviceSizes ?? DEFAULT_DEVICE_SIZES;

	return devSizes
		.map((sizeWidth) => `${urlFor(sizeWidth)} ${sizeWidth}w`)
		.join(', ');
};

/* The blur a page was given for an image, looked up by `src`.
 *
 * Isomorphic on purpose: the same component renders on the server and then
 * hydrates, so if only the server could resolve a blur the client would
 * recompute the style without it and strip the placeholder it had just
 * painted. The server fills this from the build's generated map; the page
 * carries the entries it used to the browser (see
 * `src/build/blurPlaceholders.ts` for why it is only the entries it used).
 *
 * Behind a `Symbol.for` on `globalThis` like the health and vitals
 * registries, for the same reason: the app bundle and the framework
 * runtime can be separate module copies and both have to see one map. */
const BLUR_PLACEHOLDERS_KEY = Symbol.for('absolutejs.blurPlaceholders');

/** The generated blur for `src`, or undefined when there is none — an
 *  image added at runtime, a remote URL, a format not worth blurring. */
export const blurPlaceholderFor = (src: string | undefined) => {
	if (src === undefined || src.length === 0) return undefined;
	const map: unknown = Reflect.get(globalThis, BLUR_PLACEHOLDERS_KEY);
	if (typeof map !== 'object' || map === null) return undefined;
	const direct = Reflect.get(map, src);
	if (typeof direct === 'string') return direct;
	/* An optimized `src` points at the image endpoint with the original in
	 * a query parameter, so the raw path is not the key. */
	for (const [path, dataUrl] of Object.entries(map)) {
		if (typeof dataUrl !== 'string') continue;
		if (src.includes(path) || src.includes(encodeURIComponent(path)))
			return dataUrl;
	}

	return undefined;
};

/** Whether an image is served as written rather than through the
 *  optimizer: `unoptimized`, an SVG (vector, nothing to resize, and the
 *  optimizer accepts only raster formats, so it answered 404), or a
 *  `data:`/`blob:` URL. The same rule as Next.js's `<Image>`. */
export const servedAsIs = (src: string, unoptimized: boolean | undefined) =>
	Boolean(unoptimized) ||
	src.startsWith('data:') ||
	src.startsWith('blob:') ||
	/\.svg$/i.test(src.split(/[?#]/u, 1)[0] ?? '');

export const setBlurPlaceholders = (placeholders: Record<string, string>) => {
	Reflect.set(globalThis, BLUR_PLACEHOLDERS_KEY, placeholders);
};
