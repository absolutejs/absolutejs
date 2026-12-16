import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: '`<Image src="/logo.svg">` pointed the browser at the image optimizer, which accepts only raster formats and answered 404, so the image never showed. React, Vue, Svelte and Angular\'s `Image` now serve an SVG, a `data:` URL or a `blob:` URL as written, with no `srcset`, as Next.js\'s `<Image>` does. A shared `servedAsIs(src, unoptimized)` in `@absolutejs/absolute/image` decides it for all four.',
	kind: 'fixed',
	summary:
		'`Image` serves SVG, `data:` and `blob:` sources as written instead of a 404 from the optimizer'
};
