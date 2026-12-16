import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "The CSS a React file route imports (its own, its layouts', a converted Next app's `_app`) is built to `<Page>BundledCSS`, but a React page writes its own `<head>` and nothing linked that file, so in production the page rendered unstyled (dev's on-demand page build did link it, which hid the gap). File routes now add `<link rel=\"stylesheet\">` for it to the head. Separately, with code splitting Bun writes a stylesheet several pages import once, named after the first, and the manifest was keyed by file name, so the other pages had no `<Page>BundledCSS` at all; the build now reads which stylesheet each page uses from Bun's metafile and keys it under every page that imports it.",
	kind: 'fixed',
	summary:
		'React file routes link the CSS they import in production, including a stylesheet several pages share'
};
