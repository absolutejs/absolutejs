/* `next/router` for a converted Pages Router app: `useRouter`, `withRouter`
 * and the `Router` singleton, over plain document navigation.
 *
 * The page's route reaches these hooks through `withNextPage`, which the
 * converter wraps every route page in: it reads the route pattern and
 * params the route's `load` put in the props (data.ts) and the request URL
 * the page handler adds (`url`), so the server render and the hydration
 * see the same router. Navigation loads the next document; a converted app
 * gets soft navigation when the framework's router takes over the links. */

import { type ComponentType, createElement, useContext } from 'react';
import { type Renderable, renderComponent } from './component';
import { NextFonts } from './font';
import { sharedContext } from './sharedContext';
import {
	linkBasePath,
	withLinkBasePath,
	withoutLinkBasePath
} from '../utils/linkBasePath';
import { NEXT_ROUTE_PROP, type NextParams, type NextRouteProp } from './route';

type RouteState = {
	i18n?: NextRouteProp['i18n'];
	params: NextParams;
	pattern: string;
	url: string;
};

const NextRouteContext = sharedContext<RouteState | null>('route', null);

/* Next's `asPath` and `pathname` leave the `basePath` off. */
const currentUrl = () =>
	typeof window === 'undefined'
		? '/'
		: withoutLinkBasePath(
				`${window.location.pathname}${window.location.search}`
			);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isNextParams = (value: unknown): value is NextParams =>
	isRecord(value) &&
	Object.values(value).every(
		(param) => typeof param === 'string' || Array.isArray(param)
	);

const isI18n = (value: unknown): value is NextRouteProp['i18n'] =>
	isRecord(value) &&
	typeof value.defaultLocale === 'string' &&
	Array.isArray(value.locales);

const readRouteProp = (props: Record<string, unknown>) => {
	const value = props[NEXT_ROUTE_PROP];
	if (!isRecord(value)) return null;
	const { i18n, params, pattern } = value;
	const routeProp: NextRouteProp | null =
		typeof pattern === 'string' && isNextParams(params)
			? { i18n: isI18n(i18n) ? i18n : undefined, params, pattern }
			: null;

	return routeProp;
};

/** Wraps a converted page so `useRouter` knows its route, inside the
 *  app's `_app` when it has one (`<App Component={Page} pageProps={props} />`). */
export const useNextRoute = () => {
	const route = useContext(NextRouteContext);

	return (
		route ?? {
			params: {},
			pattern: currentUrl().split('?')[0] ?? '/',
			url: currentUrl()
		}
	);
};
export const withNextPage = <Props extends Record<string, unknown>>(
	Page: ComponentType<Props>,
	pattern: string,
	App?: Renderable,
	// next.config's `i18n`, for a page with no data function to bring it.
	i18n?: NextRouteProp['i18n']
) => {
	const NextPage = (props: Props) => {
		const route = readRouteProp(props);
		const url = typeof props.url === 'string' ? props.url : currentUrl();
		const value: RouteState = {
			i18n: route?.i18n ?? i18n,
			params: route?.params ?? {},
			pattern: route?.pattern ?? pattern,
			url
		};
		const page = App
			? renderComponent(App, { Component: Page, pageProps: props })
			: createElement(Page, props);

		return createElement(
			NextRouteContext.Provider,
			{ value },
			createElement(NextFonts),
			page
		);
	};
	NextPage.displayName = Page.displayName || Page.name || 'NextPage';

	return NextPage;
};

type UrlObject = {
	hash?: string;
	pathname?: string;
	query?: Record<string, unknown>;
};
export type Url = string | UrlObject;

/* `{ pathname: '/blog/[slug]', query: { slug: 'a', page: 2 } }` → `/blog/a?page=2`. */
export const formatNextUrl = (url: Url) => {
	if (typeof url === 'string') return url;
	const query: Record<string, unknown> = { ...(url.query ?? {}) };
	const pathname = (
		url.pathname ??
		currentUrl().split('?')[0] ??
		'/'
	).replace(
		/\[(\.\.\.)?([^\]]+)\]/g,
		(_match, spread: string | undefined, name: string) => {
			const value = query[name];
			Reflect.deleteProperty(query, name);
			if (Array.isArray(value))
				return value
					.map((part) => encodeURIComponent(String(part)))
					.join('/');

			return spread
				? String(value ?? '')
				: encodeURIComponent(String(value ?? ''));
		}
	);
	const search = new URLSearchParams();
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value])
			search.append(name, String(item));
	}
	const searchText = search.toString();

	return `${pathname}${searchText ? `?${searchText}` : ''}${url.hash ? `#${url.hash}` : ''}`;
};

type Handler = (...args: unknown[]) => void;
type RouterEvents = {
	emit: (type: string, ...args: unknown[]) => void;
	off: (type: string, handler: Handler) => void;
	on: (type: string, handler: Handler) => void;
};
type RouterActions = {
	back: () => void;
	beforePopState: (_callback: unknown) => undefined;
	events: RouterEvents;
	forward: () => void;
	prefetch: (_url: Url) => Promise<void>;
	push: (url: Url, asUrl?: Url, _options?: unknown) => Promise<boolean>;
	reload: () => void;
	replace: (url: Url, asUrl?: Url, _options?: unknown) => Promise<boolean>;
};
const listeners = new Map<string, Set<Handler>>();
/** `Router.events`: `routeChangeStart` and friends. A document navigation
 *  fires `routeChangeStart` before it leaves; the rest never fire. */
const events: RouterEvents = {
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

const navigateTo = (url: Url, asUrl: Url | undefined, replace: boolean) => {
	// The route under the app's `basePath`, as Next's router sends it.
	const target = withLinkBasePath(formatNextUrl(asUrl ?? url));
	if (typeof window === 'undefined') return Promise.resolve(false);
	events.emit('routeChangeStart', target, { shallow: false });
	if (replace) window.location.replace(target);
	else window.location.assign(target);

	return Promise.resolve(true);
};

const actions: RouterActions = {
	events,
	back: () => {
		if (typeof window !== 'undefined') window.history.back();
	},
	beforePopState: (_callback: unknown) => undefined,
	forward: () => {
		if (typeof window !== 'undefined') window.history.forward();
	},
	prefetch: (_url: Url) => Promise.resolve(),
	push: (url: Url, asUrl?: Url, _options?: unknown) =>
		navigateTo(url, asUrl, false),
	reload: () => {
		if (typeof window !== 'undefined') window.location.reload();
	},
	replace: (url: Url, asUrl?: Url, _options?: unknown) =>
		navigateTo(url, asUrl, true)
};

const queryOf = (url: string, params: NextParams) => {
	const query: Record<string, string | string[]> = {};
	const search = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
	for (const [name, value] of new URLSearchParams(search)) {
		const existing = query[name];
		if (existing === undefined) query[name] = value;
		else
			query[name] = Array.isArray(existing)
				? [...existing, value]
				: [existing, value];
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
	defaultLocale: string | undefined;
	locale: string | undefined;
	locales: string[] | undefined;
	pathname: string;
	query: Record<string, string | string[]>;
	route: string;
};

const routerFor = (route: RouteState): NextRouter => ({
	...actions,
	asPath: route.url,
	basePath: linkBasePath(),
	// A path with no locale prefix, as every path is here: the default.
	defaultLocale: route.i18n?.defaultLocale,
	isFallback: false,
	isLocaleDomain: false,
	isPreview: false,
	isReady: true,
	locale: route.i18n?.defaultLocale,
	locales: route.i18n ? [...route.i18n.locales] : undefined,
	pathname: route.pattern,
	query: queryOf(route.url, route.params),
	route: route.pattern
});

type RouterSingleton = RouterActions & {
	readonly asPath: string;
	readonly pathname: string;
	readonly query: Record<string, string | string[]>;
};

/** Next's Pages Router `useRouter`. */
export const Router: RouterSingleton = {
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
export const useRouter = () => routerFor(useNextRoute());
/* The wrapped component's props are what it was given plus `router`. */
const hasRouterProp = <Props extends { router?: NextRouter }>(
	props: object
): props is Props => 'router' in props;

export const withRouter = <Props extends { router?: NextRouter }>(
	Component: ComponentType<Props>
) => {
	const WithRouter = (props: Omit<Props, 'router'>) => {
		const routed: Omit<Props, 'router'> & { router: NextRouter } = {
			...props,
			router: useRouter()
		};

		return hasRouterProp<Props>(routed)
			? createElement(Component, routed)
			: null;
	};
	WithRouter.displayName = `withRouter(${Component.displayName || Component.name || 'Component'})`;

	return WithRouter;
};

export default Router;
