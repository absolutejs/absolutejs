import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, rmSync, writeFileSync } from 'node:fs';

/* Guards before a pre-rendered page (docs/PARTIAL_PRERENDERING_PLAN.md).
 *
 * A pre-rendered page is answered from disk before any route runs, so a
 * route's guards — its `beforeHandle`, an Elysia `.guard()`, a `derive` that
 * refuses, a file route's `layout.server.ts` — never saw the visitor. A page
 * marked guarded (its capture asked `isPrerendering()`, which is how a guard
 * lets the pre-renderer through) is instead served only after a PROBE: the
 * visitor's request runs through the real app, every hook included, and
 * stops at the first page handler it reaches. Reaching one means the guards
 * let the visitor through, and the cached page is sent; anything a guard
 * answers on the way (a redirect, a 401) is the response instead.
 *
 * The page handlers check `activeGuardProbe()` before rendering anything,
 * and a file route checks it before its `load`, so the probe costs the
 * hooks and whatever the handler does before it renders — not the render.
 * A route that answers without a page handler runs in full, and any 2xx
 * from it counts as through.
 *
 * The storage is on globalThis under Symbol.for, so the server runtime and
 * every framework's page-handler bundle share one. */

const PROBE_STORAGE_KEY = Symbol.for('absolutejs.guardProbe');
const PROBE_HEADER = 'X-Absolute-Guard-Probe';
const NO_CONTENT = 204;

const isProbeStorage = (value: unknown): value is AsyncLocalStorage<true> =>
	value instanceof AsyncLocalStorage;

const probeStorage = () => {
	const existing: unknown = Reflect.get(globalThis, PROBE_STORAGE_KEY);
	if (isProbeStorage(existing)) return existing;
	const created = new AsyncLocalStorage<true>();
	Reflect.set(globalThis, PROBE_STORAGE_KEY, created);

	return created;
};

/** The answer a page handler gives a guard probe in place of rendering:
 *  the request got through every guard. `undefined` outside a probe. */
export const guardProbeAnswer = () =>
	probeStorage().getStore() === true
		? new Response(null, {
				headers: { [PROBE_HEADER]: 'through' },
				status: NO_CONTENT
			})
		: undefined;

export type GuardProbeInput = {
	bypassHeader: string;
	bypassValue: string;
	handle: (request: Request) => Promise<Response>;
	request: Request;
};

/** Runs the visitor's request through the app as far as its page handler.
 *  `undefined` when the guards let it through; otherwise what they
 *  answered, to send as the response. */
export const probeGuards = async ({
	bypassHeader,
	bypassValue,
	handle,
	request
}: GuardProbeInput) => {
	const headers = new Headers(request.headers);
	// Past the pre-rendered page, to the route itself.
	headers.set(bypassHeader, bypassValue);
	const probe = new Request(request.url, { headers, method: 'GET' });
	const response = await probeStorage().run(true, () => handle(probe));
	if (response.headers.get(PROBE_HEADER) === 'through') return undefined;
	if (response.ok) {
		await response.body?.cancel().catch(() => undefined);

		return undefined;
	}

	return response;
};

/* A page captured while one of its guards stood aside is stored with
 * `<page>.guarded` beside it. Its presence is the whole signal: a page
 * without one is served straight from disk, as before. */
const guardedPath = (htmlPath: string) =>
	htmlPath.replace(/\.html$/, '.guarded');

/** Response header: the capture asked `isPrerendering()` (a guard let the
 *  pre-renderer through), so visitors must pass the guards first. */
export const PRERENDER_GUARDED_HEADER = 'X-Absolute-Prerender-Guarded';

export const isGuardedPrerender = (htmlPath: string) =>
	existsSync(guardedPath(htmlPath));

export const writeGuardedMarker = (htmlPath: string, response: Response) => {
	if (response.headers.get(PRERENDER_GUARDED_HEADER) === '1') {
		writeFileSync(guardedPath(htmlPath), '');

		return true;
	}
	rmSync(guardedPath(htmlPath), { force: true });

	return false;
};
