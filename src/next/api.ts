/* A Next.js API route (`pages/api/**`), served unchanged by Elysia.
 *
 *   server.use(new Elysia().all('/api/posts/:id', nextApiRoute(handler, { pattern: '/api/posts/[id]' })))
 *
 * The handler gets Next's `req` and `res` (nodeShims.ts) and the response
 * is whatever it sends. This is a Fetch boundary by nature: a Next handler
 * writes headers and a body, so the adapter answers with the Response it
 * built rather than typed data. */

import type { Context } from 'elysia';
import { type NextRouteInfo, toNextParams } from './route';
import {
	createNextApiResponse,
	createNextRequest,
	type NextQuery
} from './nodeShims';

type NextApiHandler = (
	req: ReturnType<typeof createNextRequest>,
	res: ReturnType<typeof createNextApiResponse>['res']
) => unknown;

const queryOf = (
	request: Request,
	params: Record<string, string | string[]>
) => {
	const query: NextQuery = {};
	for (const [name, value] of new URL(request.url).searchParams) {
		const existing = query[name];
		if (existing === undefined) query[name] = value;
		else
			query[name] = Array.isArray(existing)
				? [...existing, value]
				: [existing, value];
	}

	return { ...query, ...params };
};

/** An Elysia handler that runs a Next API route. */
export const nextApiRoute =
	(handler: NextApiHandler, route: NextRouteInfo) =>
	// Elysia gives a route without params none at all.
	async ({
		body,
		params,
		request
	}: Pick<Context, 'body' | 'request'> & { params?: Context['params'] }) => {
		const nextParams = toNextParams(params, route);
		const { done, isSent, res } = createNextApiResponse();
		const req = createNextRequest(
			request,
			queryOf(request, nextParams),
			body
		);
		// The response is answered once it is sent, whether or not the
		// handler's promise ever settles: next-connect's never does when the
		// matched handler sends without calling `next()`, and Next answers
		// then too. A handler may also send after it returns (a callback, a
		// stream): then `done` is waited for, as Next does.
		const handled = Promise.resolve()
			.then(() => handler(req, res))
			.then(
				() => undefined,
				(error: unknown) => ({ error })
			);
		const first = await Promise.race([
			done.then((response) => ({ response })),
			handled
		]);
		if (first && 'response' in first) return first.response;
		if (first && !isSent()) {
			console.error(
				`[absolutejs] API route ${route.pattern} threw:`,
				first.error
			);

			return new Response('Internal Server Error', { status: 500 });
		}

		return done;
	};
