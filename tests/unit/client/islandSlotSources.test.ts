import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

afterAll(() => GlobalRegistrator.unregister());

const { islandSlotRelocationScript, relocateIslandSlotSources } =
	await import('../../../src/core/islandSlotSources');
const { liftIslandSlots, restoreIslandSlots } =
	await import('../../../src/client/islandSlots');

/* React slot content rendered in the page's tree, after its island, and
 * moved into the island as the page loads. */

const PAGE = `<div data-island="true" data-component="Tabs" data-absolute-slot-owner="k1"><div><absolute-slot name="first"></absolute-slot></div></div>
<div data-absolute-slot-source="k1" data-absolute-slot-name="first"><p id="a">A</p></div>
<div data-absolute-slot-source="k1" data-absolute-slot-name="later"><p id="b">B</p></div>
<p id="after">after</p>`;

beforeEach(() => {
	document.body.innerHTML = PAGE;
});

describe('moving slot content into its island', () => {
	test('removes the island’s noscript copy first, and only its own', () => {
		document.body.insertAdjacentHTML(
			'beforeend',
			'<noscript data-absolute-slot-noscript="k1"></noscript><noscript data-absolute-slot-noscript="k2"></noscript>'
		);
		relocateIslandSlotSources(document, 'k1');

		expect(
			document.querySelector('[data-absolute-slot-noscript="k1"]')
		).toBeNull();
		expect(
			document.querySelector('[data-absolute-slot-noscript="k2"]')
		).not.toBeNull();
		relocateIslandSlotSources(document);
		expect(document.querySelectorAll('noscript')).toHaveLength(0);
	});

	test('into the matching slot, and a hidden holder for one not rendered yet', () => {
		const shown = document.getElementById('a');
		relocateIslandSlotSources(document);

		const island = document.querySelector('[data-component="Tabs"]');
		expect(island?.querySelector('absolute-slot[name="first"] #a')).toBe(
			shown
		);
		const held = island?.querySelector('[data-absolute-slot-held="later"]');
		expect(held?.hasAttribute('hidden')).toBe(true);
		expect(held?.querySelector('#b')?.textContent).toBe('B');
		expect(
			document.querySelectorAll('[data-absolute-slot-source]')
		).toHaveLength(0);
		expect(document.getElementById('after')).not.toBeNull();
	});

	test('the inline script does the same on its own, and removes itself', () => {
		const script = document.createElement('script');
		script.textContent = islandSlotRelocationScript('k1');
		document.body.append(script);
		// What the browser does with it: run the source as written.
		new Function(
			script.textContent.replace(
				'document.currentScript&&document.currentScript.remove();',
				''
			)
		)();

		expect(
			document.querySelector('[data-component="Tabs"] absolute-slot #a')
		).not.toBeNull();
		expect(
			document.querySelectorAll('[data-absolute-slot-source]')
		).toHaveLength(0);
	});

	test('only the given island’s content, when a key is given', () => {
		document.body.innerHTML += `<div data-island="true" data-absolute-slot-owner="k2"><absolute-slot name="x"></absolute-slot></div><div data-absolute-slot-source="k2" data-absolute-slot-name="x">X</div>`;
		relocateIslandSlotSources(document, 'k2');

		expect(
			document.querySelectorAll('[data-absolute-slot-source="k1"]')
		).toHaveLength(2);
		expect(
			document.querySelectorAll('[data-absolute-slot-source="k2"]')
		).toHaveLength(0);
	});

	test('the runtime adopts a held slot’s nodes themselves, for when the island renders it', () => {
		relocateIslandSlotSources(document);
		const island = document.querySelector('[data-component="Tabs"]');
		if (!island) throw new Error('no island');
		const later = document.getElementById('b');
		liftIslandSlots(island);
		restoreIslandSlots(island);

		expect(island.querySelector('[data-absolute-slot-held]')).toBeNull();
		const slot = document.createElement('absolute-slot');
		slot.setAttribute('name', 'later');
		island.firstElementChild?.append(slot);
		expect(slot.querySelector('#b')).toBe(later);
	});
});
