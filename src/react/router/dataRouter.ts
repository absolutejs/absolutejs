/* `<UniversalRouter routes>`: react-router's data mode, rendered on the
 * server with its loaders' data and hydrated in the browser with it.
 *
 * On the server the route loaders run before the page is sent: the
 * render waits on them (React holds the shell until a component that
 * suspends outside any boundary has its data), then renders the matched
 * routes with what they returned, and react-router's own script carries
 * that data to the browser, where `createBrowserRouter` reads it and
 * hydrates without running the loaders again. Later navigations run
 * them in the browser, as react-router's data mode does.
 *
 * What a loader decides becomes the response: a thrown or returned
 * `redirect()` is a redirect, an address no route matches is the app's
 * 404, and an error a route's `errorElement` shows keeps its status code
 * (a loader's `data(…, { status: 404 })`, or 500 for a throw). */

import {
	createElement,
	type ReactNode,
	use,
	useCallback,
	useMemo
} from 'react';
import {
	createBrowserRouter,
	createStaticHandler,
	createStaticRouter,
	matchRoutes,
	Outlet,
	type RouteObject,
	RouterProvider,
	ScrollRestoration,
	type StaticHandler,
	type StaticHandlerContext,
	StaticRouterProvider,
	useNavigate
} from 'react-router';
import { readCspNonce } from '../../utils/cspNonceRef';
import { PAGE_SIGNAL } from '../../utils/pageSignalKey';
import {
	currentRequest,
	currentRequestEntry,
	notePageStatus
} from '../../utils/pageStatusRef';
import {
	type NavigateOptions,
	type RouterNavigation,
	RouterNavigationContext
} from './navigationContext';

type BrowserRouter = ReturnType<typeof createBrowserRouter>;

export type DataRouterOptions = {
	basename: string | undefined;
	location: string;
	routes: RouteObject[];
	scrollRestoration: boolean;
};

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const ROOT_ID = 'absolute-data-router';

const toPathname = (href: string) => {
	if (typeof window === 'undefined') return href;

	try {
		return new URL(href, window.location.href).pathname;
	} catch {
		return href;
	}
};

type RootProps = { routes: RouteObject[]; scrollRestoration: boolean };

/* The route every app route sits under: it publishes the router's
 * `navigate` for `<Link>` and restores scroll, both of which need to be
 * inside the router. It renders nothing of its own. */
const DataRouterRoot = ({ routes, scrollRestoration }: RootProps) => {
	const routerNavigate = useNavigate();
	const navigate = useCallback(
		(href: string, options: NavigateOptions = {}) => {
			void routerNavigate(href, { replace: options.replace === true });
		},
		[routerNavigate]
	);
	const matches = useCallback(
		(href: string) => matchRoutes(routes, toPathname(href)) !== null,
		[routes]
	);
	const value = useMemo<RouterNavigation>(
		() => ({ matches, navigate }),
		[matches, navigate]
	);
	const outlet: ReactNode = createElement(Outlet);
	const restoration = scrollRestoration
		? createElement(ScrollRestoration, { nonce: readCspNonce() })
		: null;

	return createElement(
		RouterNavigationContext.Provider,
		{ value },
		outlet,
		restoration
	);
};

const wrapRoutes = (routes: RouteObject[], scrollRestoration: boolean) => {
	const root: RouteObject = {
		children: routes,
		element: createElement(DataRouterRoot, { routes, scrollRestoration }),
		id: ROOT_ID
	};

	return [root];
};

/* ------------------------------------------------------------ server */

type ServerResult = StaticHandlerContext | Response;

const handlers = new WeakMap<RouteObject[], StaticHandler>();
/* One loader run per request: React calls the component again once the
 * data is in, and must be handed the same promise. Keyed by the
 * request's entry and the address, so routes written inline (a new array
 * each render) still find it. Outside a request (a test rendering the
 * page by hand) the routes array is the key. */
const results = new WeakMap<object, Map<string, Promise<ServerResult>>>();

const pageSignalError = (signal: object) => {
	const error = new Error('react-router answered the page');
	Reflect.set(error, PAGE_SIGNAL, signal);

	return error;
};

const handlerFor = (
	routes: RouteObject[],
	scrollRestoration: boolean,
	basename: string | undefined
) => {
	const existing = handlers.get(routes);
	if (existing) return existing;
	const created = createStaticHandler(wrapRoutes(routes, scrollRestoration), {
		basename
	});
	handlers.set(routes, created);

	return created;
};

const loaderRequest = (location: string) => {
	const request = currentRequest();
	const { href } = new URL(location, request?.url ?? 'http://localhost');

	return new Request(href, {
		headers: request?.headers,
		signal: request?.signal
	});
};

const serverResult = (handler: StaticHandler, options: DataRouterOptions) => {
	const owner = currentRequestEntry() ?? options.routes;
	const forOwner =
		results.get(owner) ?? new Map<string, Promise<ServerResult>>();
	results.set(owner, forOwner);
	const existing = forOwner.get(options.location);
	if (existing) return existing;
	const created = handler.query(loaderRequest(options.location));
	forOwner.set(options.location, created);

	return created;
};

const answerResponse = (response: Response) => {
	const location = response.headers.get('location');
	if (location && REDIRECT_STATUSES.includes(response.status)) {
		throw pageSignalError({
			kind: 'redirect',
			location,
			status: response.status
		});
	}
	throw new Error(
		`A react-router loader answered the page with a ${response.status} response; only a redirect can answer a page`
	);
};

/* Suspends until the loaders have run, so it is rendered where nothing
 * above it is a boundary: the page's shell waits for it. */
const ServerDataRouter = (options: DataRouterOptions) => {
	const { basename, location, routes, scrollRestoration } = options;
	const { pathname } = new URL(location, 'http://localhost');
	if (matchRoutes(routes, pathname, basename) === null) {
		throw pageSignalError({ kind: 'not-found' });
	}
	const handler = handlerFor(routes, scrollRestoration, basename);
	const result = use(serverResult(handler, options));
	if (result instanceof Response) return answerResponse(result);
	if (result.statusCode !== 200) notePageStatus(result.statusCode);

	return createElement(StaticRouterProvider, {
		context: result,
		nonce: readCspNonce(),
		router: createStaticRouter(handler.dataRoutes, result)
	});
};

/* ----------------------------------------------------------- browser */

/* One router per routes array: an HMR update that re-runs the page
 * module defines a new array, and gets a router for it. */
const browserRouters = new WeakMap<
	RouteObject[],
	BrowserRouter | Promise<BrowserRouter>
>();

type LazyRoute = RouteObject & { lazy?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/* A route whose code loads on demand has to have it before hydrating:
 * a router still loading a matched route renders its fallback, not the
 * server's markup. */
const resolveLazy = async (route: LazyRoute) => {
	const { lazy } = route;
	if (typeof lazy === 'function') {
		const loaded: unknown = await lazy();
		if (isRecord(loaded)) Object.assign(route, loaded);
	} else if (isRecord(lazy)) {
		const entries = await Promise.all(
			Object.entries(lazy).map(async ([key, load]) => [
				key,
				typeof load === 'function' ? await load() : load
			])
		);
		Object.assign(route, Object.fromEntries(entries));
	}
	delete route.lazy;
};

const createRouter = (wrapped: RouteObject[], basename: string | undefined) =>
	createBrowserRouter(wrapped, { basename });

const browserRouterFor = (options: DataRouterOptions) => {
	const { basename, routes, scrollRestoration } = options;
	const existing = browserRouters.get(routes);
	if (existing) return existing;
	const wrapped = wrapRoutes(routes, scrollRestoration);
	const lazyMatches = (
		matchRoutes(wrapped, window.location, basename) ?? []
	).filter(({ route }) => 'lazy' in route && route.lazy !== undefined);
	const created =
		lazyMatches.length === 0
			? createRouter(wrapped, basename)
			: Promise.all(
					lazyMatches.map(({ route }) => resolveLazy(route))
				).then(() => createRouter(wrapped, basename));
	browserRouters.set(routes, created);

	return created;
};

const BrowserDataRouter = (options: DataRouterOptions) => {
	const pending = browserRouterFor(options);
	// Not `instanceof Promise`: a router cached before zone.js loaded
	// (Angular zone mode) is a native promise, which fails that check
	// once the global `Promise` is ZoneAwarePromise.
	const router = 'then' in pending ? use(pending) : pending;

	return createElement(RouterProvider, { router });
};

export const DataRouter = (options: DataRouterOptions) =>
	createElement(
		typeof window === 'undefined' ? ServerDataRouter : BrowserDataRouter,
		options
	);
