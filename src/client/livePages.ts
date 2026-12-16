import { invalidateKeepingPage } from './invalidate';

/* Live pages in the browser (server side: core/livePages.ts).
 *
 * A page answered with live topics carries them in a JSON script at the
 * end of its document. This listens on the server's event stream for
 * those topics and, when one fires, refreshes the page in place
 * (`invalidateKeepingPage()`: new props for the mounted page, regions and
 * islands updated, a page without a framework morphed), so what was
 * typed and what is open stays.
 *
 * One connection per browser, not per tab: a browser allows six
 * connections to a server over HTTP/1.1, and a seventh tab's stream would
 * hold every later request back. The tab holding a Web Lock is the
 * leader: it opens the one stream, for every open page's topics, and
 * passes each event to the other tabs on a BroadcastChannel; when it
 * closes, the lock passes to another tab, which opens the stream again.
 * A browser without either opens a stream per tab. */

const CHANNEL_NAME = 'absolutejs-live';
const LOCK_NAME = 'absolutejs-live';
const LIVE_ELEMENT_ID = '__absolute_live';
// Several changes in quick succession are one refresh.
const COALESCE_MS = 100;
const RECONNECT_DEBOUNCE_MS = 50;

type Subscription = { sig?: string; topics: string[] };
type LivePage = { src: string; subscription: Subscription };

type Message =
	| { kind: 'announce'; page: LivePage | undefined; tab: string }
	| { kind: 'event'; topic: string }
	| { kind: 'hello' }
	| { kind: 'leave'; tab: string }
	| { kind: 'reconnected' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isSubscription = (value: unknown): value is Subscription =>
	isRecord(value) &&
	Array.isArray(value.topics) &&
	value.topics.every((topic) => typeof topic === 'string') &&
	(value.sig === undefined || typeof value.sig === 'string');

const isLivePage = (value: unknown): value is LivePage =>
	isRecord(value) &&
	typeof value.src === 'string' &&
	isSubscription(value.subscription);

const isMessage = (value: unknown): value is Message =>
	isRecord(value) && typeof value.kind === 'string';

/* The page's topics, from the last element of its kind: a page served
 * from the pre-render store can carry the copy written when it was
 * rendered as well as one for the request. */
const readPage = () => {
	const elements = document.querySelectorAll(`script#${LIVE_ELEMENT_ID}`);
	const element = elements[elements.length - 1];
	const src = element?.getAttribute('data-src');
	if (!element || !src) return undefined;
	try {
		const subscription: unknown = JSON.parse(element.textContent ?? '');
		const page: LivePage | undefined = isSubscription(subscription)
			? { src, subscription }
			: undefined;

		return page;
	} catch {
		return undefined;
	}
};

const streamUrl = (src: string, subscriptions: Subscription[]) =>
	`${src}?s=${encodeURIComponent(JSON.stringify(subscriptions))}`;

const topicOf = (data: unknown) => {
	if (typeof data !== 'string') return undefined;
	try {
		const parsed: unknown = JSON.parse(data);
		const topic = isRecord(parsed) ? parsed.topic : undefined;

		return typeof topic === 'string' ? topic : undefined;
	} catch {
		return undefined;
	}
};

const newTabId = () =>
	typeof crypto !== 'undefined' && 'randomUUID' in crypto
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random()}`;

/* One stream for `subscriptions`, reopened only when they change. Each
 * event's topic goes to `onTopic`; `onReconnected` runs when the stream
 * comes back after dropping, since events sent while it was down are
 * lost. */
const createStream = (
	onTopic: (topic: string) => void,
	onReconnected: () => void
) => {
	let source: EventSource | undefined;
	let key = '';

	const open = (pages: LivePage[]) => {
		const subscriptions = pages
			.map((page) => page.subscription)
			.filter((subscription) => subscription.topics.length > 0);
		const unique = [
			...new Map(
				subscriptions.map((subscription) => [
					JSON.stringify(subscription),
					subscription
				])
			).values()
		];
		const [first] = pages;
		const next =
			first && unique.length > 0 ? streamUrl(first.src, unique) : '';
		if (next === key) return;
		key = next;
		source?.close();
		source = undefined;
		if (next === '') return;
		const opened = new EventSource(next);
		let dropped = false;
		opened.addEventListener('message', (event) => {
			const topic = topicOf(event.data);
			if (topic !== undefined) onTopic(topic);
		});
		opened.addEventListener('error', () => {
			dropped = true;
		});
		opened.addEventListener('open', () => {
			if (!dropped) return;
			dropped = false;
			onReconnected();
		});
		source = opened;
	};

	return { open };
};

/** Refresh this page in place whenever the server publishes a topic it
 *  showed (`revalidateTag`, `revalidatePath`). The build starts it on
 *  every page when the config sets `live: true`; it does nothing on a page
 *  that carries no topics. */
export const startLivePages = () => {
	if (typeof window === 'undefined' || typeof EventSource === 'undefined')
		return;
	const tab = newTabId();
	let page = readPage();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let missedWhileHidden = false;

	const refresh = () => {
		if (document.hidden) {
			missedWhileHidden = true;

			return;
		}
		invalidateKeepingPage().catch(() => undefined);
	};
	const schedule = () => {
		if (!page) return;
		clearTimeout(timer);
		timer = setTimeout(refresh, COALESCE_MS);
	};
	const onTopic = (topic: string) => {
		if (page?.subscription.topics.includes(topic)) schedule();
	};

	document.addEventListener('visibilitychange', () => {
		if (document.hidden || !missedWhileHidden) return;
		missedWhileHidden = false;
		schedule();
	});

	const shared =
		typeof BroadcastChannel !== 'undefined' &&
		typeof navigator !== 'undefined' &&
		'locks' in navigator;
	if (!shared) {
		const stream = createStream(onTopic, schedule);
		const reopen = () => {
			page = readPage();
			stream.open(page ? [page] : []);
		};
		window.addEventListener('absolute:after-navigate', reopen);
		reopen();

		return;
	}

	const channel = new BroadcastChannel(CHANNEL_NAME);
	const send = (message: Message) => channel.postMessage(message);
	const pages = new Map<string, LivePage>();
	let leading = false;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	const stream = createStream(
		(topic) => {
			onTopic(topic);
			send({ kind: 'event', topic });
		},
		() => {
			schedule();
			send({ kind: 'reconnected' });
		}
	);
	const reconnect = () => {
		clearTimeout(reconnectTimer);
		reconnectTimer = setTimeout(
			() => stream.open([...pages.values()]),
			RECONNECT_DEBOUNCE_MS
		);
	};
	const record = (id: string, entry: LivePage | undefined) => {
		if (entry) pages.set(id, entry);
		else pages.delete(id);
		reconnect();
	};
	const announce = () => {
		if (leading) record(tab, page);
		else send({ kind: 'announce', page, tab });
	};

	channel.addEventListener('message', (event) => {
		const message: unknown = event.data;
		if (!isMessage(message)) return;
		if (message.kind === 'event') onTopic(message.topic);
		if (message.kind === 'reconnected') schedule();
		if (message.kind === 'hello') announce();
		if (!leading) return;
		if (message.kind === 'announce')
			record(
				message.tab,
				isLivePage(message.page) ? message.page : undefined
			);
		if (message.kind === 'leave') record(message.tab, undefined);
	});
	window.addEventListener('absolute:after-navigate', () => {
		page = readPage();
		announce();
	});
	window.addEventListener('pagehide', () => {
		if (!leading) send({ kind: 'leave', tab });
	});

	// Held for as long as this tab is open: the promise never settles.
	navigator.locks
		.request(
			LOCK_NAME,
			() =>
				new Promise<never>(() => {
					leading = true;
					record(tab, page);
					// The tabs already open say what they show.
					send({ kind: 'hello' });
				})
		)
		.catch(() => undefined);
	announce();
};
