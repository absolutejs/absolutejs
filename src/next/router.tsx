/* `next/router` for a converted Pages Router app: `useRouter`, `withRouter`
 * and the `Router` singleton, over plain document navigation.
 *
 * The page's route reaches these hooks through `withNextPage`, which the
 * converter wraps every route page in: it reads the route pattern and
 * params the route's `load` put in the props (data.ts) and the request URL
 * the page handler adds (`url`), so the server render and the hydration
 * see the same router. Navigation loads the next document; a converted app
 * gets soft navigation when the framework's router takes over the links. */

import { type ComponentType, createContext, createElement, useContext } from 'react';
import { type Renderable, renderComponent } from './component';
import { NextFonts } from './font';
import { NEXT_ROUTE_PROP, type NextParams, type NextRouteProp } from './route';

type RouteState = { params: NextParams; pattern: string; url: string };

const NextRouteContext = createContext<RouteState | null>(null);

const currentUrl = () =>
	typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}`;

const readRouteProp = (props: Record<string, unknown>): NextRouteProp | null => {
	const value = props[NEXT_ROUTE_PROP];
	if (typeof value !== 'object' || value === null) return null;
	const { params, pattern } = value as Partial<NextRouteProp>;

	return typeof pattern === 'string' && typeof params === 'object' && params !== null
		? { params, pattern }
		: null;
};

/** Wraps a converted page so `useRouter` knows its route, inside the
 *  app's `_app` when it has one (`<App Component={Page} pageProps={props} />`). */
export const withNextPage = <Props extends Record<string, unknown>>(
	Page: ComponentType<Props>,
	pattern: string,
	App?: Renderable
) => {
	const NextPage = (props: Props) => {
		const route = readRouteProp(props);
		const url = typeof props.url === 'string' ? props.url : currentUrl();
		const value: RouteState = { params: route?.params ?? {}, pattern: route?.pattern ?? pattern, url };
		const page = App ? renderComponent(App, { Component: Page, pageProps: props }) : createElement(Page, props);

		return createElement(NextRouteContext.Provider, { value }, createElement(NextFonts), page);
	};
	NextPage.displayName = Page.displayName || Page.name || 'NextPage';

	return NextPage;
};

/** The route of the page being rendered: its pattern, params and URL. */
export const useNextRoute = () => {
	const route = useContext(NextRouteContext);

	return route ?? { params: {}, pattern: currentUrl().split('?')[0] ?? '/', url: currentUrl() };
};

type UrlObject = { hash?: string; pathname?: string; query?: Record<string, unknown> };
export type Url = string | UrlObject;

/* `{ pathname: '/blog/[slug]', query: { slug: 'a', page: 2 } }` → `/blog/a?page=2`. */
export const formatNextUrl = (url: Url) => {
	if (typeof url === 'string') return url;
	const query = { ...(url.query ?? {}) };
	const pathname = (url.pathname ?? currentUrl().split('?')[0] ?? '/').replace(
		/\[(\.\.\.)?([^\]]+)\]/g,
		(_match, spread: string | undefined, name: string) => {
			const value = query[name];
			Reflect.deleteProperty(query, name);
			if (Array.isArray(value)) return value.map((part) => encodeURIComponent(String(part))).join('/');

			return spread ? String(value ?? '') : encodeURIComponent(String(value ?? ''));
		}
	);
	const search = new URLSearchParams();
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value]) search.append(name, String(item));
	}
	const searchText = search.toString();

	return `${pathname}${searchText ? `?${searchText}` : ''}${url.hash ? `#${url.hash}` : ''}`;
};

type Handler = (...args: unknown[]) => void;
const listeners = new Map<string, Set<Handler>>();
/** `Router.events`: `routeChangeStart` and friends. A document navigation
 *  fires `routeChangeStart` before it leaves; the rest never fire. */
const events = {
	emit: (type: string, ...args: unknown[]) => {
		for (const handler of listeners.get(type) ?? []) handler(...args);
	},
	off: (type: string, handler: Handler) => {
		listeners.get(type)?.delete(handler);
	},
	on: (type: string, handler: Handler) => {
		const set = listeners.get(type) ?? new Set<Handler>();
		set.add(handler);
		listeners.set(type, set);
	}
};

const go = (url: Url, as: Url | undefined, replace: boolean) => {
	const target = formatNextUrl(as ?? url);
	if (typeof window === 'undefined') return Promise.resolve(false);
	events.emit('routeChangeStart', target, { shallow: false });
	if (replace) window.location.replace(target);
	else window.location.assign(target);

	return Promise.resolve(true);
};

const actions = {
	back: () => {
		if (typeof window !== 'undefined') window.history.back();
	},
	beforePopState: (_callback: unknown) => undefined,
	events,
	forward: () => {
		if (typeof window !== 'undefined') window.history.forward();
	},
	prefetch: (_url: Url) => Promise.resolve(),
	push: (url: Url, as?: Url, _options?: unknown) => go(url, as, false),
	reload: () => {
		if (typeof window !== 'undefined') window.location.reload();
	},
	replace: (url: Url, as?: Url, _options?: unknown) => go(url, as, true)
};

const queryOf = (url: string, params: NextParams) => {
	const query: Record<string, string | string[]> = {};
	const search = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
	for (const [name, value] of new URLSearchParams(search)) {
		const existing = query[name];
		if (existing === undefined) query[name] = value;
		else query[name] = Array.isArray(existing) ? [...existing, value] : [existing, value];
	}

	return { ...query, ...params };
};

export type NextRouter = typeof actions & {
	asPath: string;
	basePath: string;
	isFallback: boolean;
	isLocaleDomain: boolean;
	isPreview: boolean;
	isReady: boolean;
	locale: string | undefined;
	pathname: string;
	query: Record<string, string | string[]>;
	route: string;
};

const routerFor = (route: RouteState): NextRouter => ({
	...actions,
	asPath: route.url,
	basePath: '',
	isFallback: false,
	isLocaleDomain: false,
	isPreview: false,
	isReady: true,
	locale: undefined,
	pathname: route.pattern,
	query: queryOf(route.url, route.params),
	route: route.pattern
});

/** Next's Pages Router `useRouter`. */
export const useRouter = () => routerFor(useNextRoute());

/** Next's `withRouter`: the router as a `router` prop. */
export const withRouter = <Props extends { router?: NextRouter }>(Component: ComponentType<Props>) => {
	const WithRouter = (props: Omit<Props, 'router'>) =>
		createElement(Component, { ...props, router: useRouter() } as Props);
	WithRouter.displayName = `withRouter(${Component.displayName || Component.name || 'Component'})`;

	return WithRouter;
};

/** Next's default `Router` export: navigation without a hook. */
export const Router = {
	...actions,
	get asPath() {
		return currentUrl();
	},
	get pathname() {
		return currentUrl().split('?')[0] ?? '/';
	},
	get query() {
		return queryOf(currentUrl(), {});
	}
};

export default Router;
