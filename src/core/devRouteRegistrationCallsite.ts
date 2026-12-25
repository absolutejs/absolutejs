import { AsyncLocalStorage } from 'node:async_hooks';
import { basename } from 'node:path';
import { Elysia } from 'elysia';
import { recordRouteSource, routeSourceOf } from './routeSources';
import { normalizePath } from '../utils/normalizePath';

type RouteCallsiteStore = { callsite?: string };
type RouteCallsiteStorage = AsyncLocalStorage<RouteCallsiteStore>;
type RouteMethod = (this: unknown, ...args: unknown[]) => unknown;

const ROUTE_CALLSITE_STORAGE_KEY = Symbol.for(
	'absolutejs.devRouteRegistrationCallsiteStorage'
);
const ROUTE_CALLSITE_PATCHED_KEY = Symbol.for(
	'absolutejs.devRouteRegistrationCallsitePatched'
);
const NODE_ENV_KEY = 'NODE_ENV';

const ROUTE_METHOD_NAMES = [
	'all',
	'delete',
	'get',
	'head',
	'options',
	'patch',
	'post',
	'put'
] as const;

// Names of the framework page-request helpers. A GET route whose
// handler source mentions any of these is treated as a page route by
// the sitemap generator. Keep in sync with the page handlers exported
// from each framework's pageHandler module.
const PAGE_HANDLER_NAMES = [
	'handleReactPageRequest',
	'handleSveltePageRequest',
	'handleVuePageRequest',
	'handleAngularPageRequest',
	'handleHTMLPageRequest',
	'handleHTMXPageRequest'
] as const;

/* In dev, the registration patch replaces each handler with a wrapper
 * whose `.toString()` no longer mentions the original page-helper name —
 * which used to break sitemap discovery. We instead peek at the raw
 * handler at registration time (where it still has its real source) and
 * record per-route info keyed by the resulting wrapper here. The
 * sitemap looks up `route.handler` to identify page routes and to read
 * any literal `sitemap: { ... }` block the user passed to a
 * `handle*PageRequest` call. In prod no wrapping happens, so the same
 * helpers fall through to inspecting the raw handler directly. */
type PageHandlerInfo = {
	/** The unwrapped handler function — its `.toString()` exposes the
	 *  literal `handle*PageRequest({ ... })` call source. */
	originalHandler: (...args: unknown[]) => unknown;
};

const pageHandlerWrappers = new WeakMap<
	(...args: unknown[]) => unknown,
	PageHandlerInfo
>();
const isPageHandlerFunction = (
	value: unknown
): value is (...args: unknown[]) => unknown => typeof value === 'function';

const handlerSourceMentionsPageHelper = (
	handler: (...args: unknown[]) => unknown
) => {
	const source = handler.toString();

	return PAGE_HANDLER_NAMES.some((name) => source.includes(name));
};

export const getOriginalPageHandlerSource = (handler: unknown) => {
	if (!isPageHandlerFunction(handler)) return undefined;
	const info = pageHandlerWrappers.get(handler);

	return (info?.originalHandler ?? handler).toString();
};
export const isPageHandler = (handler: unknown) => {
	if (!isPageHandlerFunction(handler)) return false;
	if (pageHandlerWrappers.has(handler)) return true;

	return handlerSourceMentionsPageHelper(handler);
};

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === 'object';

const isAsyncLocalStorage = (value: unknown): value is RouteCallsiteStorage =>
	isObjectRecord(value) &&
	'getStore' in value &&
	typeof value.getStore === 'function' &&
	'run' in value &&
	typeof value.run === 'function';

const isRouteMethod = (value: unknown): value is RouteMethod =>
	typeof value === 'function';

const getRouteCallsiteStorage = () => {
	const value = Reflect.get(globalThis, ROUTE_CALLSITE_STORAGE_KEY);
	if (value === null || typeof value === 'undefined') {
		return undefined;
	}

	return isAsyncLocalStorage(value) ? value : undefined;
};

const ensureRouteCallsiteStorage = () => {
	const existing = getRouteCallsiteStorage();
	if (existing) {
		return existing;
	}

	const storage = new AsyncLocalStorage<RouteCallsiteStore>();
	Reflect.set(globalThis, ROUTE_CALLSITE_STORAGE_KEY, storage);

	return storage;
};

/* The dev server runs a COPY of the server entry, written beside it as
 * `.absolutejs-hmr-<pid>-bootstrap-<n>.ts`, so that is the file a stack
 * frame names. The copy is the entry byte for byte — the line and
 * column are right — and it is the entry the developer has open. */
const ENTRY_COPY_NAME = /\.absolutejs-hmr-\d+-(?:bootstrap-)?\d+\.[^./\\:]+/;

const entryNameForCopies = () => {
	const entry = process.env.ABSOLUTE_SERVER_ENTRY;

	return entry ? basename(entry) : undefined;
};

const normalizeCallsitePath = (value: string) => {
	const cwd = normalizePath(process.cwd());
	const relative = normalizePath(value)
		.replace(`${cwd}/`, '')
		.replace(cwd, '')
		.replace(/^\.\/+/, '');
	const entryName = entryNameForCopies();

	return entryName ? relative.replace(ENTRY_COPY_NAME, entryName) : relative;
};

const shouldIgnoreRouteCallsiteFrame = (rawFrame: string) => {
	const frame = normalizePath(rawFrame);

	return (
		frame.includes('/node_modules/') ||
		frame.includes('/dist/') ||
		frame.includes('/src/core/devRouteRegistrationCallsite.')
	);
};

/* Two frame shapes: `at name (/path:1:2)` and, for top-level module
 * code, a bare `at /path:1:2`. The bare form used to stop at the first
 * space, so a project under a directory with a space in its name
 * (`~/Local Documents/app`) had no callsite for any route registered at
 * the top level of a module — which is most of them. */
/* A path starts with `/`, or on Windows with a drive (`D:\`). */
const getRouteCallsiteLocation = (frame: string) =>
	frame.match(/\(((?:\/|[A-Za-z]:[\\/])[^)]+:\d+:\d+)\)$/)?.[1] ??
	frame.match(/^at ((?:\/|[A-Za-z]:[\\/]).+:\d+:\d+)$/)?.[1];

const extractRouteRegistrationCallsite = (stack: string) => {
	const location = stack
		.split('\n')
		.slice(1)
		.map((line) => line.trim())
		.filter((frame) => !shouldIgnoreRouteCallsiteFrame(frame))
		.map((frame) => getRouteCallsiteLocation(frame))
		.find((frameLocation) => frameLocation !== undefined);

	return location ? normalizeCallsitePath(location) : undefined;
};

const captureRouteRegistrationCallsite = () => {
	const { stack } = new Error();
	if (!stack) {
		return undefined;
	}

	return extractRouteRegistrationCallsite(stack);
};

const wrapRouteHandlerWithCallsite = (handler: unknown, callsite?: string) => {
	if (typeof handler !== 'function' || !callsite) {
		return handler;
	}

	const storage = ensureRouteCallsiteStorage();
	const routeHandler = handler;

	return function wrappedRouteHandler(this: unknown, ...args: unknown[]) {
		return storage.run({ callsite }, () =>
			Reflect.apply(routeHandler, this, args)
		);
	};
};

const createPatchedRouteMethod = (
	originalMethod: RouteMethod,
	methodName: string
) =>
	function patchedRouteMethod(
		this: unknown,
		path: unknown,
		...routeArguments: unknown[]
	) {
		// Elysia 2 route overloads are `(path, handler)` and
		// `(path, hooks, handler)`. The handler is therefore the second route
		// argument only when a hooks argument is present.
		const handlerIndex = routeArguments.length >= 2 ? 1 : 0;
		const handler = routeArguments[handlerIndex];
		const callsite = captureRouteRegistrationCallsite();
		const wrapped = wrapRouteHandlerWithCallsite(handler, callsite);

		/* Record page-route registrations now, while the raw handler
		 * still exposes its real source. After this point the wrapper
		 * replaces it and `.toString()` no longer mentions the
		 * `handle*PageRequest` helper, so the sitemap can't discover
		 * the route by inspection. The wrapper itself goes into the
		 * `pageHandlerWrappers` map keyed by reference, with the
		 * original handler kept alive for later `.toString()` reads
		 * (used to extract literal `sitemap: { ... }` metadata). */
		if (
			methodName === 'get' &&
			isPageHandlerFunction(handler) &&
			isPageHandlerFunction(wrapped) &&
			handlerSourceMentionsPageHelper(handler)
		) {
			pageHandlerWrappers.set(wrapped, {
				originalHandler: handler
			});
		}

		/* For `absolute routes`. A source the caller already recorded on
		 * its handler wins — the file router names the route file, where
		 * this patch would only see the framework's own registration
		 * loop — and it has to be carried onto the wrapper, which is
		 * the function Elysia keeps. */
		const source =
			routeSourceOf(handler) ??
			(callsite
				? { kind: 'call' as const, location: callsite }
				: undefined);
		if (source) recordRouteSource(wrapped, source);

		routeArguments[handlerIndex] = wrapped;

		return Reflect.apply(originalMethod, this, [path, ...routeArguments]);
	};

export const getCurrentRouteRegistrationCallsite = () =>
	getRouteCallsiteStorage()?.getStore()?.callsite;
export const patchElysiaRouteRegistrationCallsites = () => {
	if (process.env[NODE_ENV_KEY] === 'production') {
		return;
	}

	if (Reflect.get(globalThis, ROUTE_CALLSITE_PATCHED_KEY) === true) {
		return;
	}

	const { prototype } = Elysia;
	ROUTE_METHOD_NAMES.forEach((methodName) => {
		const originalMethod = Reflect.get(prototype, methodName);
		if (!isRouteMethod(originalMethod)) return;
		Reflect.set(
			prototype,
			methodName,
			createPatchedRouteMethod(originalMethod, methodName)
		);
	});

	Reflect.set(globalThis, ROUTE_CALLSITE_PATCHED_KEY, true);
};
