import { Elysia } from 'elysia';
import { logError } from '../utils/logger';
import { requireCurrentIslandRegistry } from './currentIslandRegistry';
import { DEFERRED_ISLANDS_PATH, verifyDeferredIsland } from './deferredIslands';
import { renderIslandMarkup } from './renderIslandMarkup';
import { findIslandStylesheet } from './islandStylesheet';
import { renderTimeoutMs } from './renderTimeout';
import {
	createServerDataCollector,
	serverDataEntries
} from '../vue/serverDataPayload';

/* `POST /__absolute/islands`: renders the deferred islands a page could not
 * hold (core/deferredIslands.ts, docs/DEFERRED_ISLANDS_PLAN.md).
 *
 * The body is `{ "tokens": [...] }`, one signed token per placeholder. The
 * answer streams one JSON line per distinct token as its render finishes:
 *
 *   {"i":[0],"html":"<div data-island=…>…</div>","style":"/…/Cart.css"}
 *   {"i":[4],"html":"…","data":{"cart":{"data":{…}}}}   a Vue island's
 *                              useServerData results, for the loader to
 *                              merge into window.__ABSOLUTE_SERVER_DATA__
 *   {"i":[1,3],"stale":true}   not signed by this server's key
 *   {"i":[2],"error":true}     the render threw or ran out of time
 *
 * `i` lists the placeholders the line is for: a page that repeats an
 * island sends its token twice and it is rendered once.
 *
 * Each island is rendered for the visitor who asked, inside their request:
 * `cookies()` and `headers()` read theirs, and the answer is `private,
 * no-store` so no shared cache keeps one visitor's island for the next.
 *
 * What keeps it from being a render-anything service:
 *
 * - Only what a token names is rendered, and tokens are signed.
 * - A request from another site is refused. The body has to be JSON, which
 *   a cross-site form cannot send and a cross-site `fetch` cannot send
 *   without a preflight this route never answers; and a browser that says
 *   where the request came from (`Sec-Fetch-Site`, else `Origin`) has to
 *   say this site.
 * - At most `MAX_TOKENS` tokens, and a declared length of at most
 *   `MAX_BODY_BYTES`.
 * - Each render is bounded by `rendering.timeout`.
 * - The rate limiter has a default rule for this path (plugins/rateLimit.ts),
 *   which an app's own rule for it replaces. */

const MAX_TOKENS = 32;
// 256 KiB: room for MAX_TOKENS tokens with generous props.
const MAX_BODY_BYTES = 262_144;

const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const PAYLOAD_TOO_LARGE = 413;
const UNSUPPORTED_MEDIA_TYPE = 415;

const refuse = (status: number, message: string) =>
	new Response(message, {
		headers: {
			'cache-control': 'no-store',
			'content-type': 'text/plain; charset=utf-8'
		},
		status
	});

const isSameSite = (request: Request) => {
	const site = request.headers.get('sec-fetch-site');
	if (site !== null) return site === 'same-origin';
	const origin = request.headers.get('origin');
	if (origin === null) return true;
	const host =
		request.headers.get('x-forwarded-host') ?? request.headers.get('host');
	try {
		return host !== null && new URL(origin).host === host;
	} catch {
		return false;
	}
};

const isStringArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const LENGTH_REQUIRED = 411;

const tokensOf = (body: unknown) => {
	const tokens: unknown =
		typeof body === 'object' && body !== null
			? Reflect.get(body, 'tokens')
			: undefined;
	if (!isStringArray(tokens) || tokens.length === 0) return BAD_REQUEST;

	return tokens.length > MAX_TOKENS ? PAYLOAD_TOO_LARGE : tokens;
};

/* The tokens, from a body under its size cap. A browser sends a string
 * body with its length, so a request without one is refused. Mounted in
 * an app, Elysia has parsed the JSON before the handler runs (Bun's
 * server-wide body limit bounds that read) and hands it over as `parsed`;
 * called directly, the body is read here. */
const readTokens = async (request: Request, parsed: unknown) => {
	const length = request.headers.get('content-length');
	if (length === null) return LENGTH_REQUIRED;
	if (Number(length) > MAX_BODY_BYTES) return PAYLOAD_TOO_LARGE;
	if (request.bodyUsed) return tokensOf(parsed);
	try {
		return tokensOf(JSON.parse(await request.text()));
	} catch {
		return BAD_REQUEST;
	}
};

/* Token → the placeholders that sent it, in first-seen order. */
const groupTokens = (tokens: string[]) => {
	const groups = new Map<string, number[]>();
	tokens.forEach((token, index) => {
		const existing = groups.get(token);
		if (existing) existing.push(index);
		else groups.set(token, [index]);
	});

	return groups;
};

const withinBudget = async (render: Promise<string>) => {
	const timeout = renderTimeoutMs();
	if (timeout === undefined) return render;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Render exceeded ${timeout}ms.`)),
			timeout
		);
	});
	try {
		return await Promise.race([render, expired]);
	} finally {
		clearTimeout(timer);
	}
};

const answerFor = async (token: string, indexes: number[]) => {
	const island = verifyDeferredIsland(token);
	if (!island) return { i: indexes, stale: true };
	try {
		/* The island's own collector: its results go out on its line,
		 * since the page's head was sent long ago. */
		const serverData = createServerDataCollector();
		const html = await withinBudget(
			renderIslandMarkup(requireCurrentIslandRegistry(), island, {
				serverData
			})
		);

		/* The page never rendered the island, so nothing linked its
		 * stylesheet; the loader links it before placing the markup. */
		const style = findIslandStylesheet(
			island.framework,
			island.component
		)?.href;
		const data = serverDataEntries(serverData);

		return {
			html,
			i: indexes,
			...(data === undefined ? {} : { data }),
			...(style === undefined ? {} : { style })
		};
	} catch (error) {
		logError(
			`Deferred island ${island.framework}/${island.component} failed to render`,
			error instanceof Error ? error : String(error)
		);

		return { error: true, i: indexes };
	}
};

const streamAnswers = (groups: Map<string, number[]>) => {
	const encoder = new TextEncoder();

	return new ReadableStream<Uint8Array>({
		start: async (controller) => {
			await Promise.all(
				[...groups].map(async ([token, indexes]) => {
					const answer = await answerFor(token, indexes);
					controller.enqueue(
						encoder.encode(`${JSON.stringify(answer)}\n`)
					);
				})
			);
			controller.close();
		}
	});
};

export const deferredIslandEndpoint = () =>
	new Elysia({ name: 'absolutejs-deferred-islands' }).post(
		DEFERRED_ISLANDS_PATH,
		({ body, request }) => handleDeferredIslandsRequest(request, body)
	);

export const handleDeferredIslandsRequest = async (
	request: Request,
	parsed?: unknown
) => {
	if (!isSameSite(request))
		return refuse(FORBIDDEN, 'Cross-site island requests are refused.');
	const type = request.headers.get('content-type') ?? '';
	if (!type.toLowerCase().startsWith('application/json'))
		return refuse(UNSUPPORTED_MEDIA_TYPE, 'Expected application/json.');
	const tokens = await readTokens(request, parsed);
	if (tokens === LENGTH_REQUIRED)
		return refuse(LENGTH_REQUIRED, 'Send the body with its length.');
	if (tokens === PAYLOAD_TOO_LARGE)
		return refuse(
			PAYLOAD_TOO_LARGE,
			`At most ${MAX_TOKENS} islands per request.`
		);
	if (tokens === BAD_REQUEST)
		return refuse(BAD_REQUEST, 'Expected { "tokens": [...] }.');

	return new Response(streamAnswers(groupTokens(tokens)), {
		headers: {
			'cache-control': 'private, no-store',
			'content-type': 'application/x-ndjson; charset=utf-8',
			'x-content-type-options': 'nosniff'
		}
	});
};
