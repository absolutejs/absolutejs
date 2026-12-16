import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "An imported image (`import hero from './hero.jpg'`, then `<Image src={hero}>`) is a path Bun writes relative to the importing chunk (`./hero-x1.jpg`), and the optimizer answered 404 for it, so the image never showed. The optimizer URL now names the file at the build root, where Bun emits it and where it is served. The change is in the shared `buildOptimizedUrl`, so React, Vue, Svelte and Angular's `Image` all get it, and server and client render the same URL.",
	kind: 'fixed',
	summary:
		'`Image` with an imported image file no longer 404s at the optimizer'
};
