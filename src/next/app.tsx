/* `next/app` for a converted app, and the root layout that runs a Next
 * `_app` and `_document` unchanged.
 *
 * The converter moves `pages/_app` and `pages/_document` beside the routes
 * and writes `routes/layout.tsx` as `nextRootLayout({ App, Document })`.
 * The page arrives as the layout's children; `_app` gets it as `Component`
 * (rendering the children) with empty `pageProps`, the way Next renders a
 * page with no data, and `_document`'s `<Main />` is where the result goes.
 * So `Component.getLayout`, providers and global CSS in `_app` keep
 * working, and `_document`'s `<Html lang>`, `<Head>` links and `<body>`
 * attributes become the document. */

import { type ComponentType, createElement, Fragment, type ReactNode } from 'react';
import { DocumentMain } from './document';
import DefaultDocument from './document';

export type AppProps<PageProps = any> = {
	Component: ComponentType<PageProps> & { getLayout?: (page: ReactNode) => ReactNode };
	pageProps: PageProps;
	router?: unknown;
};
export type AppContext = { Component: ComponentType; ctx: Record<string, unknown>; router: unknown };
export type AppInitialProps = { pageProps: any };

/** Next's default `App`: renders the page. `App.getInitialProps` gives empty page props. */
export default class App<Props = Record<string, unknown>> {
	static getInitialProps = async (_context: AppContext): Promise<AppInitialProps> => ({ pageProps: {} });
	declare props: Props;
	render(): ReactNode {
		const { Component, pageProps } = this.props as unknown as AppProps;

		return createElement(Component, pageProps);
	}
}

type Renderable = ComponentType<any> | (new (props: any) => { render(): ReactNode });

const isClass = (component: Renderable): component is new (props: any) => { render(): ReactNode } =>
	typeof component === 'function' && typeof component.prototype?.render === 'function';

/* A class component (`class MyApp extends App`, `class MyDocument extends
   Document`) whose base class here isn't React's: instantiate and render. */
const render = (component: Renderable, props: Record<string, unknown>) => {
	if (!isClass(component)) return createElement(component, props);
	const Rendered = () => {
		const instance = new component(props);
		(instance as { props?: unknown }).props = props;

		return instance.render();
	};

	return createElement(Rendered);
};

/** The root layout for a converted Pages Router app. */
export const nextRootLayout = ({ App: CustomApp, Document = DefaultDocument }: { App?: Renderable; Document?: Renderable } = {}) => {
	const RootLayout = ({ children }: { children?: ReactNode }) => {
		const Page = () => createElement(Fragment, null, children);
		const page = CustomApp ? render(CustomApp, { Component: Page, pageProps: {} }) : children;

		return createElement(DocumentMain.Provider, { value: page }, render(Document, {}));
	};

	return RootLayout;
};
