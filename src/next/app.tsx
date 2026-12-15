/* `next/app` for a converted app, and the root layout that runs a Next
 * `_app` and `_document` unchanged.
 *
 * The converter moves `pages/_app` and `pages/_document` to `shell/`.
 * Each page is wrapped as `withNextPage(Page, pattern, App)`, which renders
 * `<App Component={Page} pageProps={props} />` the way Next does, so
 * providers fed from `pageProps`, `Component.getLayout` and global CSS in
 * `_app` keep working. `routes/layout.tsx` is `nextRootLayout({ Document })`:
 * `_document`'s `<Html lang>`, `<Head>` links and `<body>` attributes
 * become the document, with the page where `<Main />` is. */

import { type ComponentType, createElement, type ReactNode } from 'react';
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

/** The root layout for a converted Pages Router app: `_document` (or
 *  Next's default) with the page where `<Main />` is. `_app` wraps each
 *  page in `withNextPage`, where the page's props are. */
export const nextRootLayout = ({
	Document = DefaultDocument
}: { Document?: Renderable } = {}) => {
	const RootLayout = ({ children }: { children?: ReactNode }) =>
		createElement(
			DocumentMain.Provider,
			{ value: children },
			renderComponent(Document, {})
		);

	return RootLayout;
};
