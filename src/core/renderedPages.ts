/* Which page each route renders, for tools that show a project's pages
 * (`/__absolute/routes`, Studio's code view and page list).
 *
 * Elysia knows every route and its final path (`app.routes`), but not which
 * page a handler renders: that is the framework's concept, and it is only
 * certain when the page renders. Source-reading guessed it from the server
 * file and failed on every shape it did not expect: a handler passed by
 * reference, a block body, a helper, a group or plugin prefix (Embroidery
 * Place and Management, 2026-12-01). So:
 *
 * - Every page handler names its page as it renders (`withRenderSpan`), and
 *   that is recorded against the route pattern that matched. Exact, for any
 *   way the route was written.
 * - Before a route has rendered, its page is read from its handler's own
 *   source (the registered function, so a handler passed by reference is
 *   its real body). A handler that only calls a helper says nothing there,
 *   and is reported as unknown rather than guessed.
 *
 * Dev only. The map hangs off `globalThis` because the app's bundle and the
 * framework runtime can hold separate copies of this module. */
import { relative } from 'node:path';
import { isProductionRuntime } from '../utils/runtimeMode';
import { normalizePath } from '../utils/normalizePath';

export type RenderedPage = {
	framework: string;
	name: string;
};

export type RoutePage = RenderedPage & {
	/** Project-relative page source, when the dev build knows it. */
	source: string | null;
	/** `rendered`: seen rendering for this route. `handler`: read from the
	 *  route handler's source before it has rendered. */
	via: 'handler' | 'rendered';
};

type PageRenderStore = {
	renderedPage?: RenderedPage;
	request: Request;
	route?: string;
};

type PageSourceLookup = (name: string) => string | undefined;

const RENDERED_PAGES_KEY = Symbol.for('absolutejs.renderedPages');
const PAGE_SOURCE_LOOKUP_KEY = Symbol.for('absolutejs.pageSourceLookup');
const PAGE_HELPER =
	/\bhandle(React|Svelte|Vue|Angular|HTML|HTMX)PageRequest\b/g;
const FRAMEWORK_OF: Record<string, string> = {
	Angular: 'angular',
	HTML: 'html',
	HTMX: 'htmx',
	React: 'react',
	Svelte: 'svelte',
	Vue: 'vue'
};

const renderedPages = () => {
	const existing: unknown = Reflect.get(globalThis, RENDERED_PAGES_KEY);
	if (existing instanceof Map) return existing;
	const created = new Map<string, RenderedPage>();
	Reflect.set(globalThis, RENDERED_PAGES_KEY, created);

	return created;
};

const routeKeyOf = (store: PageRenderStore) => {
	// Elysia names the pattern for dynamic routes only; a static route's
	// pattern is its path.
	if (store.route !== undefined) return store.route;
	try {
		return new URL(store.request.url).pathname;
	} catch {
		return undefined;
	}
};

/** For tests and a dev runtime that rebuilds in place. */
export const clearRenderedPages = () => {
	renderedPages().clear();
};

/** A handler's page, read from its own source: the last page helper it
 *  calls (earlier ones are fallbacks, like a not-found page), and the
 *  `Page:` or `…Index` key in that call. Null when the source does not say. */
export const pageFromHandlerSource = (source: string) => {
	const calls = [...source.matchAll(PAGE_HELPER)];
	const call = calls.at(-1);
	if (call?.index === undefined) return null;
	const framework = FRAMEWORK_OF[call[1] ?? ''] ?? 'react';
	const rest = source.slice(call.index);
	const name =
		/\bPage:\s*([A-Za-z_$][\w$]*)/.exec(rest)?.[1] ??
		/asset\(\s*[\w$]+\s*,\s*['"`]([\w$]+?)Index['"`]\s*\)/.exec(rest)?.[1];
	if (!name) return null;
	const page: RenderedPage = { framework, name };

	return page;
};

export const pageSourceOf = (name: string) => {
	const lookup: unknown = Reflect.get(globalThis, PAGE_SOURCE_LOOKUP_KEY);
	if (typeof lookup !== 'function') return null;
	const source: unknown = lookup(name);
	if (typeof source !== 'string' || source === '') return null;

	return normalizePath(relative(process.cwd(), source));
};

/** Called by every page handler, through `withRenderSpan`, once it knows
 *  its page. Takes the request store so this module stays below
 *  `requestContext`, which reads it back for the response header. */
export const recordRenderedPage = (
	store: PageRenderStore | undefined,
	framework: string,
	name: string
) => {
	if (isProductionRuntime() || name === '' || !store) return;
	const page: RenderedPage = { framework, name };
	store.renderedPage = page;
	const key = routeKeyOf(store);
	if (key !== undefined) renderedPages().set(key, page);
};

/** A route's page: as rendered when it has, else from its handler. */
export const routePageOf = (
	path: string,
	handlerSource: string | undefined
) => {
	const rendered = renderedPages().get(path);
	const read =
		rendered ??
		(handlerSource ? pageFromHandlerSource(handlerSource) : null);
	if (!read) return null;
	const page: RoutePage = {
		...read,
		source: pageSourceOf(read.name),
		via: rendered ? 'rendered' : 'handler'
	};

	return page;
};

/** The dev build's page registry, as a name → absolute source lookup. */
export const setPageSourceLookup = (lookup: PageSourceLookup | undefined) => {
	Reflect.set(globalThis, PAGE_SOURCE_LOOKUP_KEY, lookup);
};
