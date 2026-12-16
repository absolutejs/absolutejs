/* Requests that still carry the app's `basePath`.
 *
 * `basePath` was written for an app behind a proxy that strips the prefix
 * before the request arrives (`/studio/projects/abc` in front, `/` here),
 * and every URL the framework hands the browser carries it. Started
 * directly, or behind a proxy that passes the path through, the same app
 * answered 404 for its own URLs: the page asked for
 * `/docs/react/indexes/…` and only `/react/indexes/…` was served. This
 * serves both. A request under the prefix is sent through the server
 * again without it, so a stripping proxy sees no change and the app also
 * runs the way a Next.js app with `basePath` does.
 *
 * Sent again rather than routed in place, as a rewrite is
 * (routingRules.ts): the stripped path may be a page, a route, a static
 * file or a file route, each behind the same `fetch`. The re-sent request
 * is marked so it is not stripped twice: an app at `/docs` with a route of
 * its own at `/docs/intro` is reached as `/docs/docs/intro`, not as both.
 * The mark carries a token made when the process started, so a visitor
 * cannot send it to skip the strip.
 *
 * Registered first, so the hooks after it (the request log, the rate
 * limit) see the request once, at the address the app serves. */

import { Elysia } from 'elysia';
import { getBasePath } from '../utils/basePath';

type Dispatch = (request: Request) => Promise<Response> | Response;

export type BasePathPrefixOptions = {
	/** The prefix. Defaults to the process's (`getBasePath()`). */
	basePath?: string;
	/** Serves the stripped request. Defaults to the running server's
	 *  `fetch`; a test with no server passes its app's `handle`. */
	dispatch?: Dispatch;
};

const STRIPPED_HEADER = 'x-absolute-base-path';
const STRIP_TOKEN = crypto.randomUUID();

export const basePathPrefix = (options: BasePathPrefixOptions = {}) => {
	const basePath = options.basePath ?? getBasePath();
	if (basePath === '')
		return new Elysia({ name: 'absolutejs-base-path-none' });

	return new Elysia({ name: 'absolutejs-base-path', seed: basePath })
		.onRequest(({ request, server }) => {
			if (request.headers.get(STRIPPED_HEADER) === STRIP_TOKEN)
				return undefined;
			const url = new URL(request.url);
			const stripped = strippedBasePath(url.pathname, basePath);
			if (stripped === undefined) return undefined;
			url.pathname = stripped;
			const inner = new Request(url, request);
			inner.headers.set(STRIPPED_HEADER, STRIP_TOKEN);
			const dispatch =
				options.dispatch ??
				(server ? (next: Request) => server.fetch(next) : undefined);

			// Nothing to send it through: served as it came, as before.
			return dispatch ? dispatch(inner) : undefined;
		})
		.as('global');
};

/** The path under the prefix, or `undefined` when `pathname` is not
 *  under it. `/docs` is the app's root, as `/docs/` is. */
export const strippedBasePath = (pathname: string, basePath: string) => {
	if (basePath === '') return undefined;
	if (pathname === basePath) return '/';
	if (!pathname.startsWith(`${basePath}/`)) return undefined;

	return pathname.slice(basePath.length);
};
