import { describe, expect, test } from 'bun:test';
import { watchStartup } from '../../../../src/dev/client/startupFailure';

const ORIGIN = 'http://localhost:3000';

/* Its own listener list, not EventTarget: other unit tests install a DOM
 * whose Event the built-in EventTarget refuses. */
type Listener = (event: Event) => void;
type FakePage = {
	addEventListener: (type: string, listener: Listener) => void;
	document: { readyState: DocumentReadyState };
	emit: (type: string, fields?: Record<string, unknown>) => void;
	location: { origin: string };
	removeEventListener: (type: string, listener: Listener) => void;
};

const fakeWindow = (readyState: DocumentReadyState = 'loading') => {
	const listeners = new Map<string, Set<Listener>>();
	const page: FakePage = {
		document: { readyState },
		location: { origin: ORIGIN },
		addEventListener: (type: string, listener: (event: Event) => void) => {
			const forType = listeners.get(type) ?? new Set();
			forType.add(listener);
			listeners.set(type, forType);
		},
		emit: (type: string, fields: Record<string, unknown> = {}) => {
			const event: Record<string, unknown> = { type, ...fields };
			listeners
				.get(type)
				?.forEach((listener) =>
					Reflect.apply(listener, undefined, [event])
				);
		},
		removeEventListener: (
			type: string,
			listener: (event: Event) => void
		) => {
			listeners.get(type)?.delete(listener);
		}
	};

	return page;
};
const fail = (page: FakePage, filename: string) =>
	page.emit('error', { filename });

describe('a page that failed to start', () => {
	test('its own module throwing while it loads counts', () => {
		const page = fakeWindow();
		const failed = watchStartup(page);
		fail(page, `${ORIGIN}/@src/react/App.tsx?t=1`);
		expect(failed()).toBe(true);
	});

	test("another origin's script failing does not", () => {
		const page = fakeWindow();
		const failed = watchStartup(page);
		fail(page, 'https://analytics.example.com/tag.js');
		fail(page, '');
		expect(failed()).toBe(false);
	});

	test('an error after the page loaded does not', () => {
		const page = fakeWindow();
		const failed = watchStartup(page);
		page.emit('load');
		fail(page, `${ORIGIN}/@src/react/App.tsx`);
		expect(failed()).toBe(false);
	});

	test('a client loaded after the page started watches nothing', () => {
		const page = fakeWindow('complete');
		const failed = watchStartup(page);
		fail(page, `${ORIGIN}/@src/react/App.tsx`);
		expect(failed()).toBe(false);
	});
});
