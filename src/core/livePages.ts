import { onWorkerMessage, publishToWorkers } from './workerBus';
import { Elysia } from 'elysia';
import { withBasePath } from '../utils/basePath';
import { nonceAttr } from '../utils/cspNonceRef';
import {
	hasSigningSecret,
	signingSecret,
	signValue,
	verifyValue
} from '../utils/signingSecret';
import {
	type AbsoluteRequestStore,
	getAbsoluteRequestStoreFor
} from './requestContext';
import {
	recordAbsoluteFailure,
	recordAbsoluteProblem,
	recordAbsoluteSuccess
} from '../health/log';

/* Live pages: a change on the server refreshes every open page that
 * shows it (docs/BEYOND_NEXT_PLAN.md).
 *
 * The model is the cache tags the app already declares. A render's
 * `cacheTag('posts')` calls, plus the page's own path, are the page's
 * topics; they travel to the browser in a JSON script at the end of the
 * document (`LIVE_ELEMENT_ID`), signed when there is a secret, so a
 * browser can listen only for topics a page it was served read. The
 * browser (client/livePages.ts) listens on `LIVE_UPDATES_PATH`, a
 * Server-Sent Events stream. `revalidateTag('posts')` and
 * `revalidatePath('/blog')` publish on the hub, every page listening for
 * the topic refreshes in place, and the refresh is an ordinary request
 * with the visitor's own credentials: an event names a topic and carries
 * no data.
 *
 * The hub is in-process by default. An app on several instances gives
 * every instance a hub that shares events between them
 * (`setLiveHub(liveHubOver(bus))`, over a Postgres or Redis channel bus),
 * since the instance a change is made on is rarely the one holding a
 * given page's stream. State sits on `globalThis` under
 * `Symbol.for` keys: the server entry and the framework's own modules may
 * be separate bundles, and a publish in one must reach streams opened by
 * another. */

export const LIVE_ELEMENT_ID = '__absolute_live';
/** The manifest key of the browser script (build/islandBootstrap.ts). */
export const LIVE_PAGES_MANIFEST_KEY = 'AbsoluteLivePages';
export const LIVE_UPDATES_PATH = '/__absolute/updates';

const HUB_KEY = Symbol.for('absolutejs.liveHub');
const ENABLED_KEY = Symbol.for('absolutejs.livePagesEnabled');
const SIGN_PURPOSE = 'live-topics';
const HEARTBEAT_MS = 25_000;
const MAX_TOPICS = 200;
const MAX_SETS = 50;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;

/** What a topic event looks like on the wire. */
export type LiveEvent = { topic: string };

/** A publish/subscribe hub for topic events. `liveHubOver(bus)` makes
 *  one shared between instances; `@absolutejs/sync`'s `createReactiveHub()`
 *  is an in-process one. */
export type LiveHub = {
	publish: (topic: string, payload?: unknown) => void;
	subscribe: (
		topics: string[],
		listener: (event: LiveEvent) => void
	) => () => void;
};

/** What instances send each other through a shared bus. */
export type LiveBusMessage = { origin: string; topic: string };

/** A channel every instance publishes to and hears from, such as
 *  `createPostgresChannelBus()` from `@absolutejs/sync-bus-pg` or
 *  `createRedisChannelBus()` from `@absolutejs/sync-redis`. */
export type LiveChannelBus = {
	publish: (message: LiveBusMessage) => unknown;
	subscribe: (onMessage: (message: unknown) => void) => unknown;
};

/** One page's topics and the server's signature over them. */
export type LiveSubscription = {
	sig?: string;
	topics: string[];
};

const createLocalHub = () => {
	const listeners = new Map<string, Set<(event: LiveEvent) => void>>();
	const hub: LiveHub = {
		publish: (topic) => {
			listeners.get(topic)?.forEach((listener) => listener({ topic }));
		},
		subscribe: (topics, listener) => {
			topics.forEach((topic) => {
				const set = listeners.get(topic) ?? new Set();
				set.add(listener);
				listeners.set(topic, set);
			});

			return () =>
				topics.forEach((topic) => {
					const set = listeners.get(topic);
					set?.delete(listener);
					if (set?.size === 0) listeners.delete(topic);
				});
		}
	};

	return hub;
};

const isHub = (value: unknown): value is LiveHub =>
	typeof value === 'object' &&
	value !== null &&
	typeof Reflect.get(value, 'publish') === 'function' &&
	typeof Reflect.get(value, 'subscribe') === 'function';

/* Events reach the other instances (cluster workers, and machines joined
 * by `connectInstanceBus`) and theirs reach this one (workerBus.ts). With
 * no other instance, publishing to them does nothing. */
const createDefaultHub = () => {
	const local = createLocalHub();
	onWorkerMessage('live', (topic) => {
		if (typeof topic === 'string') local.publish(topic);
	});
	const hub: LiveHub = {
		subscribe: local.subscribe,
		publish: (topic) => {
			local.publish(topic);
			publishToWorkers('live', topic);
		}
	};

	return hub;
};

const currentHub = () => {
	const existing: unknown = Reflect.get(globalThis, HUB_KEY);
	if (isHub(existing)) return existing;
	const created = createDefaultHub();
	Reflect.set(globalThis, HUB_KEY, created);

	return created;
};

const isBusMessage = (value: unknown): value is LiveBusMessage =>
	typeof value === 'object' &&
	value !== null &&
	typeof Reflect.get(value, 'origin') === 'string' &&
	typeof Reflect.get(value, 'topic') === 'string';

/** A hub whose events reach every instance listening on `bus`, for an app
 *  on several instances:
 *
 *      setLiveHub(liveHubOver(createPostgresChannelBus({ sql, channel: 'absolutejs_live' })));
 *
 *  An event reaches this instance's pages at once and the others' through
 *  the bus; this instance ignores its own events coming back. */
export const liveHubOver = (bus: LiveChannelBus) => {
	const local = createLocalHub();
	const origin = crypto.randomUUID();
	void Promise.resolve(
		bus.subscribe((message) => {
			if (isBusMessage(message) && message.origin !== origin)
				local.publish(message.topic);
		})
	).then(
		() => recordAbsoluteSuccess('bus', 'live.subscribe'),
		// Live pages on this instance stop hearing the others' events.
		() => recordAbsoluteProblem('bus', 'live.subscribe', 'unsubscribed')
	);
	const hub: LiveHub = {
		subscribe: local.subscribe,
		publish: (topic) => {
			local.publish(topic);
			void Promise.resolve(bus.publish({ origin, topic })).then(
				() => recordAbsoluteSuccess('bus', 'live.publish'),
				(error: unknown) =>
					recordAbsoluteFailure('bus', 'live.publish', error)
			);
		}
	};

	return hub;
};

/** @internal Whether this server answers pages with their topics. */
export const livePagesEnabled = () =>
	Reflect.get(globalThis, ENABLED_KEY) === true;

/** The topic a page path is published as: its pathname, without a
 *  query or a trailing slash, so `/blog/` and `/blog?page=2` are `/blog`. */
export const pathTopic = (path: string) => {
	const { pathname } = new URL(path, 'http://localhost');
	const trimmed = pathname.replace(/\/+$/, '');

	return `path:${trimmed === '' ? '/' : trimmed}`;
};

/** Tell every open page at this path to refresh. `revalidatePath` does
 *  this. */
export const publishLivePath = (path: string) => {
	currentHub().publish(pathTopic(path));
};

/** Tell every open page that read one of these tags to refresh.
 *  `revalidateTag` does this; call it directly for data no page is
 *  pre-rendered from. */
export const publishLiveTags = (...tags: string[]) => {
	const hub = currentHub();
	tags.forEach((tag) => hub.publish(tagTopic(tag)));
};

/** Use `hub` for live page events, in place of the in-process one: for
 *  an app on several instances, a hub that shares events between them.
 *  Call it once at startup, before the server answers. */
export const setLiveHub = (hub: LiveHub) => {
	Reflect.set(globalThis, HUB_KEY, hub);
};

/** The topic a cache tag is published as. */
export const tagTopic = (tag: string) => `tag:${tag}`;

const signatureOf = (topics: readonly string[]) =>
	signValue(SIGN_PURPOSE, topics.join('\n'), signingSecret());

/* A browser may listen for a set of topics a page it was served carried:
 * the set as signed, or any set when this server signs nothing (no
 * secret in production). */
const isAllowed = (subscription: LiveSubscription) => {
	if (!hasSigningSecret()) return true;
	if (typeof subscription.sig !== 'string') return false;

	return verifyValue(
		SIGN_PURPOSE,
		subscription.topics.join('\n'),
		subscription.sig,
		signingSecret()
	);
};

const isStringArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const isSubscription = (value: unknown): value is LiveSubscription => {
	if (typeof value !== 'object' || value === null) return false;
	const topics: unknown = Reflect.get(value, 'topics');
	const sig: unknown = Reflect.get(value, 'sig');

	return (
		isStringArray(topics) && (sig === undefined || typeof sig === 'string')
	);
};

/* `?s=` is a JSON array of subscriptions: one per open page on this
 * browser, since one tab listens for all of them (client/livePages.ts). */
const subscriptionsOf = (raw: string | undefined) => {
	try {
		const parsed: unknown = JSON.parse(raw ?? '');

		return Array.isArray(parsed) && parsed.every(isSubscription)
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
};

const htmlEscapedJson = (value: unknown) =>
	JSON.stringify(value)
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026');

/** @internal The element that hands a page's topics to the browser. */
export const liveElementFor = (store: AbsoluteRequestStore) => {
	const { pathname } = new URL(store.request.url);
	const topics = [
		...[...(store.cacheTags ?? [])].map(tagTopic),
		pathTopic(pathname)
	];
	const subscription: LiveSubscription = hasSigningSecret()
		? { sig: signatureOf(topics), topics }
		: { topics };

	const client = globalThis.__absoluteManifest?.[LIVE_PAGES_MANIFEST_KEY];
	// Loaded once per page: a navigation that brings a new element keeps
	// the module already running, which reads the new element.
	const script = client
		? `<script type="module"${nonceAttr()} src="${client}"></script>`
		: '';

	return `<script type="application/json" id="${LIVE_ELEMENT_ID}" data-src="${withBasePath(LIVE_UPDATES_PATH)}">${htmlEscapedJson(subscription)}</script>${script}`;
};

const isHtml = (response: Response) =>
	(response.headers.get('content-type') ?? '').includes('text/html');

/** @internal The live step of the page response hooks: `value` with its
 *  topics when it is this request's page, else undefined (formActionFlash.ts,
 *  cacheTags.ts). */
export const liveResponseFor = (request: Request, value: unknown) => {
	const store = getAbsoluteRequestStoreFor(request);
	if (!store || !(value instanceof Response)) return undefined;
	const live = withLiveTopics(value, store);

	return live === value ? undefined : live;
};

/** @internal `response` with the page's topics at the end of its body,
 *  when it is a page and live pages are on. The element is written once
 *  the body has finished, so the tags a streamed render declared late are
 *  in it. */
export const withLiveTopics = (
	response: Response,
	store: AbsoluteRequestStore
) => {
	if (
		!livePagesEnabled() ||
		store.liveTopicsSent === true ||
		!isHtml(response) ||
		!response.body ||
		// Bytes appended to a compressed body are not part of it.
		response.headers.has('content-encoding') ||
		store.request.method !== 'GET'
	)
		return response;
	store.liveTopicsSent = true;
	const encoder = new TextEncoder();
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			flush: (controller) => {
				controller.enqueue(encoder.encode(liveElementFor(store)));
			}
		})
	);
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	// The ETag named the body without the element; the element is the
	// same for the same tags, so it still names this one, but a weak
	// validator says so honestly.
	const etag = headers.get('etag');
	if (etag && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`);

	return new Response(body, {
		headers,
		status: response.status,
		statusText: response.statusText
	});
};

const streamFor = (topics: string[], signal: AbortSignal) => {
	const encoder = new TextEncoder();
	const hub = currentHub();

	return new ReadableStream<Uint8Array>({
		start: (controller) => {
			const write = (chunk: string) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					// Closed by an abort that raced this write.
				}
			};
			// Opened: the browser refreshes after a reconnect, for the
			// events it may have missed while it was away.
			write(': open\n\n');
			const unsubscribe = hub.subscribe(topics, (event) =>
				write(`data: ${JSON.stringify({ topic: event.topic })}\n\n`)
			);
			const heartbeat = setInterval(
				() => write(': ping\n\n'),
				HEARTBEAT_MS
			);
			signal.addEventListener(
				'abort',
				() => {
					clearInterval(heartbeat);
					unsubscribe();
					try {
						controller.close();
					} catch {
						// Already closed.
					}
				},
				{ once: true }
			);
		}
	});
};

/** The stream open pages listen on, and the switch that makes pages carry
 *  their topics. The `absolutejs` plugin mounts it when the config sets
 *  `live: true`. */
export const livePages = () => {
	Reflect.set(globalThis, ENABLED_KEY, true);

	return new Elysia({ name: 'absolutejs-live-pages' }).get(
		LIVE_UPDATES_PATH,
		({ query, request, status }) => {
			const subscriptions = subscriptionsOf(query.s);
			if (!subscriptions || subscriptions.length > MAX_SETS)
				return status(HTTP_BAD_REQUEST, 'Expected ?s= subscriptions.');
			if (!subscriptions.every(isAllowed))
				return status(
					HTTP_FORBIDDEN,
					'These topics were not given to this browser by a page.'
				);
			const topics = [
				...new Set(subscriptions.flatMap((entry) => entry.topics))
			];
			if (topics.length > MAX_TOPICS)
				return status(HTTP_BAD_REQUEST, 'Too many topics.');

			return new Response(streamFor(topics, request.signal), {
				headers: {
					'cache-control': 'no-cache, no-transform',
					'content-type': 'text/event-stream',
					// Proxies such as nginx buffer a response unless told
					// not to, which holds events back.
					'x-accel-buffering': 'no'
				}
			});
		}
	);
};
