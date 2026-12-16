import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "With code splitting, Bun writes a stylesheet that several React pages import (an `_app` or layout's global CSS) once, named after the first page, and the manifest was keyed by file name, so every other page had no `<Page>BundledCSS` and rendered unstyled in production. The build now reads which stylesheet each page uses from Bun's metafile and keys it under every page that imports it.",
	kind: 'fixed',
	summary:
		'React pages that share a stylesheet all get it in production, not only the first'
};
