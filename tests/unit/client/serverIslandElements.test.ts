import { afterAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

afterAll(() => GlobalRegistrator.unregister());

const { capturedServerIslandElements, captureServerIslandElements } =
	await import('../../../src/client/preserveIslandMarkup');

/* The server's island elements, held by reference from the first time
 * anything looks for them, so a host that discards them (Angular's
 * `Island`) can still adopt the real one instead of writing a copy. */

const island = (component: string) => {
	const element = document.createElement('div');
	element.dataset.island = 'true';
	element.dataset.component = component;
	document.body.append(element);

	return element;
};

describe('the server’s island elements', () => {
	test('are kept after the page discards them', () => {
		const tabs = island('Tabs');
		captureServerIslandElements();
		tabs.remove();

		expect(capturedServerIslandElements()).toContain(tabs);
		expect(tabs.isConnected).toBe(false);
	});

	test('capturing again keeps what was held and adds what is new', () => {
		const first = island('First');
		captureServerIslandElements();
		first.remove();
		const second = island('Second');
		captureServerIslandElements();

		const held = capturedServerIslandElements();
		expect(held).toContain(first);
		expect(held).toContain(second);
		expect(held.filter((element) => element === first)).toHaveLength(1);
	});

	/* The islands runtime and a page's bundle each carry a copy of the
	 * module. */
	test('are shared by every copy of the module', async () => {
		const tabs = island('Shared');
		captureServerIslandElements();
		const copy: typeof import('../../../src/client/preserveIslandMarkup') =
			await import(
				`../../../src/client/preserveIslandMarkup.ts?copy=${Date.now()}`
			);

		expect(copy.capturedServerIslandElements()).toContain(tabs);
	});
});
