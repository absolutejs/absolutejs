import { describe, expect, test } from 'bun:test';
import { watchStartup } from '../../../../src/dev/client/startupFailure';

const ORIGIN = 'http://localhost:3000';

const fakeWindow = (readyState: DocumentReadyState = 'loading') => {
	const target = new EventTarget();

	return Object.assign(target, {
		document: { readyState },
		location: { origin: ORIGIN }
	});
};
const fail = (target: EventTarget, filename: string) =>
	target.dispatchEvent(Object.assign(new Event('error'), { filename }));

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
		page.dispatchEvent(new Event('load'));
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
