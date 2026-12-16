import { afterAll, describe, expect, test } from 'bun:test';
import {
	LIVE_UPDATES_PATH,
	liveHubOver,
	livePages,
	pathTopic,
	publishLivePath,
	publishLiveTags,
	setLiveHub,
	tagTopic,
	withLiveTopics,
	type LiveChannelBus,
	type LiveEvent,
	type LiveHub
} from '../../../src/core/livePages';
import type { AbsoluteRequestStore } from '../../../src/core/requestContext';

const app = livePages();

// Live pages are switched on process-wide; other test files share the
// process.
afterAll(() => {
	Reflect.deleteProperty(
		globalThis,
		Symbol.for('absolutejs.livePagesEnabled')
	);
	Reflect.deleteProperty(globalThis, Symbol.for('absolutejs.liveHub'));
});

const storeFor = (path: string, tags: string[] = []) => {
	const store: AbsoluteRequestStore = {
		cacheTags: new Set(tags),
		request: new Request(`http://localhost${path}`)
	};

	return store;
};

const subscriptionOf = async (response: Response) => {
	const html = await response.text();
	const element =
		/<script type="application\/json" id="__absolute_live"[^>]*>([^<]*)<\/script>/.exec(
			html
		);
	const parsed: unknown = JSON.parse(element?.[1] ?? 'null');

	return parsed;
};

const htmlResponse = (body: string, headers: Record<string, string> = {}) =>
	new Response(body, {
		headers: { 'content-type': 'text/html; charset=utf-8', ...headers }
	});

const openStream = (subscriptions: unknown) =>
	app.handle(
		new Request(
			`http://localhost${LIVE_UPDATES_PATH}?s=${encodeURIComponent(JSON.stringify(subscriptions))}`
		)
	);

describe('live pages', () => {
	test("a page's topics are its tags and its path, without a query or trailing slash", () => {
		expect(tagTopic('posts')).toBe('tag:posts');
		expect(pathTopic('/blog/?page=2')).toBe('path:/blog');
		expect(pathTopic('/')).toBe('path:/');
	});

	test('a page is given its topics once, at the end of its body, signed', async () => {
		const store = storeFor('/blog', ['posts']);
		const once = withLiveTopics(htmlResponse('<p>hi</p>'), store);
		const subscription = await subscriptionOf(once);
		expect(subscription).toMatchObject({
			topics: ['tag:posts', 'path:/blog']
		});
		expect(typeof Reflect.get(Object(subscription), 'sig')).toBe('string');
		// Given once: a second pass leaves the page alone.
		const again = htmlResponse('<p>hi</p>');
		expect(withLiveTopics(again, store)).toBe(again);
	});

	test('not JSON, not compressed bodies, not other methods', () => {
		const json = new Response('{}', {
			headers: { 'content-type': 'application/json' }
		});
		expect(withLiveTopics(json, storeFor('/'))).toBe(json);
		const compressed = htmlResponse('x', { 'content-encoding': 'gzip' });
		expect(withLiveTopics(compressed, storeFor('/'))).toBe(compressed);
		const post: AbsoluteRequestStore = {
			request: new Request('http://localhost/', { method: 'POST' })
		};
		const answered = htmlResponse('x');
		expect(withLiveTopics(answered, post)).toBe(answered);
	});

	test('the stream takes the topics a page was given, and refuses others', async () => {
		const subscription = await subscriptionOf(
			withLiveTopics(htmlResponse('<p></p>'), storeFor('/a', ['a']))
		);
		const accepted = await openStream([subscription]);
		expect(accepted.status).toBe(200);
		expect(accepted.headers.get('content-type')).toBe('text/event-stream');
		await accepted.body?.cancel();

		const forged = await openStream([
			{ sig: 'forged', topics: ['tag:user:1'] }
		]);
		expect(forged.status).toBe(403);
		const unsigned = await openStream([{ topics: ['tag:a'] }]);
		expect(unsigned.status).toBe(403);
		const malformed = await openStream({ topics: 'tag:a' });
		expect(malformed.status).toBe(400);
	});

	test('publishing a tag or a path reaches its listeners, through the hub the app set', () => {
		const heard: string[] = [];
		const subscribed: string[][] = [];
		const hub: LiveHub = {
			publish: (topic) => heard.push(topic),
			subscribe: (
				topics: string[],
				_listener: (event: LiveEvent) => void
			) => {
				subscribed.push(topics);

				return () => undefined;
			}
		};
		setLiveHub(hub);
		publishLiveTags('posts', 'post:42');
		publishLivePath('/blog/');
		expect(heard).toEqual(['tag:posts', 'tag:post:42', 'path:/blog']);
	});

	test('a hub over a bus reaches this instance at once and others through the bus, ignoring its own echo', () => {
		const listeners: ((message: unknown) => void)[] = [];
		const bus: LiveChannelBus = {
			publish: (message: unknown) => {
				// Every instance hears every message, its own included.
				listeners.forEach((listener) => listener(message));
			},
			subscribe: (onMessage: (message: unknown) => void) => {
				listeners.push(onMessage);

				return () => undefined;
			}
		};
		const first = liveHubOver(bus);
		const second = liveHubOver(bus);
		const heardFirst: string[] = [];
		const heardSecond: string[] = [];
		first.subscribe(['tag:a'], (event) => heardFirst.push(event.topic));
		second.subscribe(['tag:a'], (event) => heardSecond.push(event.topic));
		first.publish('tag:a');
		expect(heardFirst).toEqual(['tag:a']);
		expect(heardSecond).toEqual(['tag:a']);
	});
});
