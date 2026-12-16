/* `next/app` for a converted app, and the root layout that runs a Next
 * `_app` and `_document` unchanged.
 *
 * The converter moves `pages/_app` and `pages/_document` to `shell/`.
 * Each page is wrapped as `withNextPage(Page, pattern, App)`, which renders
 * `<App Component={Page} pageProps={props} />` the way Next does, so
 * providers fed from `pageProps`, `Component.getLayout` and global CSS in
 * `_app` keep working. `routes/layout.tsx` is `nextRootLayout({ document })`:
 * `_document`'s `<Html lang>`, `<Head>` links and `<body>` attributes
 * become the document, with the page where `<Main />` is.
 *
 * As in Next, `_document` renders on the server only. The converter hands
 * it over as `document: () => import(…)`, which the browser half
 * (app.browser.tsx) never calls: there the page hydrates inside
 * `<div id="__next">`, and the Document and what it imports (a CSS-in-JS
 * server renderer, typically) stay out of the page's JavaScript. */

import { type ComponentType, createElement, lazy, type ReactNode } from 'react';
import { type Renderable, renderComponent } from './component';
import DefaultDocument, { DocumentMain } from './document';

export type AppProps<PageProps = Record<string, unknown>> = {
	Component: ComponentType<PageProps> & {
		getLayout?: (page: ReactNode) => ReactNode;
	};
	pageProps: PageProps;
	router?: unknown;
};
export type AppContext = {
	Component: ComponentType;
	ctx: Record<string, unknown>;
	router: unknown;
};
export type AppInitialProps = { pageProps: Record<string, unknown> };

/** Next's default `App`: renders the page. `App.getInitialProps` gives empty page props. */
export default class App<Props = Record<string, unknown>> {
	static getInitialProps = async (
		_context: AppContext
	): Promise<AppInitialProps> => ({ pageProps: {} });
	declare props: Props & AppProps;
	render() {
		const { Component, pageProps } = this.props;
		// A subclass's `render()` may return any node, as in Next.
		const page: ReactNode = createElement(Component, pageProps);

		return page;
	}
}

/** A `_document` module, loaded where the document is rendered. */
export type DocumentModule = () => Promise<{ default: Renderable }>;

export type NextRootLayoutOptions = {
	/** A `_document` that also renders in the browser (and ships there). */
	Document?: Renderable;
	/** A `_document` rendered on the server only, as Next does. */
	document?: DocumentModule;
};

/* Loaded as soon as the layout module is: by the first request it is
 * there, and the document renders without suspending. A render that
 * comes first waits for it. */
const serverDocument = (load: DocumentModule) => {
	let loaded: Renderable | undefined;
	const pending = load().then((module) => {
		loaded = module.default;

		return { default: () => renderComponent(module.default, {}) };
	});
	const Pending = lazy(() => pending);

	return () =>
		loaded === undefined
			? createElement(Pending)
			: renderComponent(loaded, {});
};

/** The root layout for a converted Pages Router app: `_document` (or
 *  Next's default) with the page where `<Main />` is. `_app` wraps each
 *  page in `withNextPage`, where the page's props are. */
export const nextRootLayout = ({
	Document,
	document
}: NextRootLayoutOptions = {}) => {
	const renderDocument =
		document === undefined
			? () => renderComponent(Document ?? DefaultDocument, {})
			: serverDocument(document);
	const RootLayout = ({ children }: { children?: ReactNode }) =>
		createElement(
			DocumentMain.Provider,
			{ value: children },
			renderDocument()
		);

	return RootLayout;
};
