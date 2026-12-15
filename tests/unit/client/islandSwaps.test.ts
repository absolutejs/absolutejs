import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

/* An HTMX swap that brings new markup for an island with the same
 * `persist` key keeps the live island, with the new props. HTMX itself is
 * not loaded: the swap is done by hand between the two events HTMX
 * dispatches around one. */

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/page' }));
afterAll(() => GlobalRegistrator.unregister());

const { keepIslandsAcrossHtmxSwaps } =
	await import('../../../src/client/islandSwaps');

const island = (attributes: string, inside: string) =>
	`<div data-island="true" data-framework="react" data-component="Count" ${attributes}>${inside}</div>`;

const swap = (target: Element, html: string) => {
	document.dispatchEvent(new Event('htmx:beforeSwap'));
	target.innerHTML = html;
	document.dispatchEvent(new Event('htmx:afterSwap'));
};

beforeEach(() => {
	keepIslandsAcrossHtmxSwaps();
	document.body.innerHTML = '<div id="zone"></div>';
});

const zone = () => {
	const found = document.querySelector('#zone');
	if (!found) throw new Error('no zone');

	return found;
};

describe('an HTMX swap', () => {
	test('keeps a live island whose key the new markup has, with its props', () => {
		zone().innerHTML = island(
			`data-absolute-persist="count" data-hydrated="true" data-props='{"label":"v1"}'`,
			'<button>v1 clicked 3</button>'
		);
		const live = zone().firstElementChild;
		swap(
			zone(),
			island(
				`data-absolute-persist="count" data-props='{"label":"v2"}'`,
				'v2 clicked 0'
			)
		);

		expect(zone().firstElementChild).toBe(live);
		expect(live?.getAttribute('data-props')).toBe('{"label":"v2"}');
		expect(live?.textContent).toBe('v1 clicked 3');
		expect(document.querySelectorAll('[data-island]').length).toBe(1);
	});

	test('an island without a key is new markup, as HTMX left it', () => {
		zone().innerHTML = island(
			`data-hydrated="true" data-props='{}'`,
			'old'
		);
		const old = zone().firstElementChild;
		swap(zone(), island(`data-props='{}'`, 'new'));

		expect(zone().firstElementChild).not.toBe(old);
		expect(zone().textContent).toBe('new');
	});

	test('a different island with the same key is not swapped for it', () => {
		zone().innerHTML = island(
			`data-absolute-persist="k" data-hydrated="true" data-props='{}'`,
			'old'
		);
		swap(
			zone(),
			`<div data-island="true" data-framework="vue" data-component="Other" data-absolute-persist="k" data-props='{}'>new</div>`
		);

		expect(zone().textContent).toBe('new');
	});
});
