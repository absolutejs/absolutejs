/* The browser half of `next/app` (app.tsx). A `_document` given as
 * `document: () => import(…)` renders on the server only, as in Next: here
 * the page hydrates inside the `<div id="__next">` its `<Main />` rendered,
 * and the module is never loaded. The `<html>`, `<head>` and `<body>` the
 * server sent stay as they are. React leaves the head's children and the
 * body's other children alone, and the attributes the document gave
 * `<html>` and `<body>` are not this tree's to check. */

import { createElement, type ReactNode } from 'react';
import { renderComponent } from './component';
import DefaultDocument, { DocumentMain } from './document';
import App, { type NextRootLayoutOptions } from './app';

export type {
	AppContext,
	AppInitialProps,
	AppProps,
	DocumentModule,
	NextRootLayoutOptions
} from './app';
export default App;

const ServerDocument = ({ children }: { children?: ReactNode }) =>
	createElement(
		'html',
		{ suppressHydrationWarning: true },
		createElement('head', { suppressHydrationWarning: true }),
		createElement(
			'body',
			{ suppressHydrationWarning: true },
			createElement('div', { id: '__next' }, children)
		)
	);

export const nextRootLayout = ({
	Document,
	document
}: NextRootLayoutOptions = {}) => {
	if (document !== undefined) return ServerDocument;
	const RootLayout = ({ children }: { children?: ReactNode }) =>
		createElement(
			DocumentMain.Provider,
			{ value: children },
			renderComponent(Document ?? DefaultDocument, {})
		);

	return RootLayout;
};
