import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "A converted Pages Router app's `_document` now renders on the server only, as in Next. The converter writes `nextRootLayout({ document: () => import('../shell/_document') })`, and `next/app`'s browser half never loads that module: the page hydrates inside the `<div id=\"__next\">` that `<Main />` rendered, and the `<html>`, `<head>` and `<body>` the server sent stay as they are. The Document and what it imports (a CSS-in-JS server renderer, typically) no longer ship to the browser. A Document with something before `<Main />` in `<body>` keeps the previous form, `nextRootLayout({ Document })`, which still works.",
	kind: 'changed',
	summary:
		"A converted app's `_document` renders on the server only, as in Next",
	symbols: ['DocumentModule', 'NextRootLayoutOptions', 'nextRootLayout']
};
