import { afterAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

afterAll(() => GlobalRegistrator.unregister());

const {
	hasIslandSlots,
	hydrateAroundIslandSlots,
	liftIslandSlots,
	morphIslandSlots,
	restoreIslandSlots
} = await import('../../../src/client/islandSlots');
const { morphBody, morphIslandSlotsFrom } =
	await import('../../../src/client/morph');

/* The browser half of islands with server-rendered children: the content
 * is out of the document while the island's framework takes its markup
 * over, and comes back into whichever `<absolute-slot>` elements the
 * island renders, including ones it makes later. */

const island = (inner: string) => {
	const element = document.createElement('div');
	element.dataset.island = 'true';
	element.innerHTML = inner;
	document.body.append(element);

	return element;
};

const SERVER_MARKUP =
	'<div><absolute-slot name="first"><p id="a">A</p></absolute-slot></div>' +
	'<template data-absolute-slot="later"><p id="b">B</p></template>';

describe('hydrating an island with slots', () => {
	test('the framework sees empty slots, and the content is back after', () => {
		const element = island(SERVER_MARKUP);
		const original = element.querySelector('#a');
		let seen = '';

		hydrateAroundIslandSlots(element, () => {
			seen = element.innerHTML;
		});

		expect(seen).toBe(
			'<div><absolute-slot name="first"></absolute-slot></div>'
		);
		// The same node, not a copy: whatever was attached to it stays.
		expect(element.querySelector('#a')).toBe(original);
		expect(element.querySelector('template')).toBeNull();
	});

	test('a slot the island renders later takes its content as it connects', () => {
		const element = island(SERVER_MARKUP);
		liftIslandSlots(element);
		restoreIslandSlots(element);

		const later = document.createElement('absolute-slot');
		later.setAttribute('name', 'later');
		element.firstElementChild?.append(later);

		expect(later.querySelector('#b')?.textContent).toBe('B');
	});

	test('a recreated slot gets the same nodes the old one held', () => {
		const element = island(SERVER_MARKUP);
		hydrateAroundIslandSlots(element, () => undefined);
		const original = element.querySelector('#a');
		element.querySelector('absolute-slot')?.remove();

		const again = document.createElement('absolute-slot');
		again.setAttribute('name', 'first');
		element.firstElementChild?.append(again);

		expect(again.querySelector('#a')).toBe(original);
	});

	test('a slot renamed in place swaps to that slot’s content and back', () => {
		const element = island(SERVER_MARKUP);
		hydrateAroundIslandSlots(element, () => undefined);
		const slot = element.querySelector('absolute-slot');
		const first = element.querySelector('#a');

		// What React does with `cond ? <absolute-slot name="first"/> : <absolute-slot name="later"/>`.
		slot?.setAttribute('name', 'later');
		expect(slot?.innerHTML).toBe('<p id="b">B</p>');

		slot?.setAttribute('name', 'first');
		expect(slot?.firstChild).toBe(first);
		expect(element.querySelectorAll('#a, #b')).toHaveLength(1);
	});

	test('leaves the slots of an island nested in the content to that island', () => {
		const element = island(
			'<absolute-slot name="first"><div data-island="true">' +
				'<absolute-slot name="inner"><p id="inner">I</p></absolute-slot>' +
				'</div></absolute-slot>'
		);
		let innerDuring = '';

		hydrateAroundIslandSlots(element, () => {
			innerDuring =
				document.querySelector('#inner')?.textContent ?? 'gone';
		});

		// Lifted with the outer content, untouched inside it.
		expect(innerDuring).toBe('gone');
		expect(element.querySelector('#inner')?.textContent).toBe('I');
	});

	test('an island with no slots is hydrated as it is', () => {
		const element = island('<p>plain</p>');
		let ran = false;

		expect(hasIslandSlots(element)).toBe(false);
		hydrateAroundIslandSlots(element, () => {
			ran = true;
		});
		expect(ran).toBe(true);
		expect(element.innerHTML).toBe('<p>plain</p>');
	});

	/* The defect: the page's own bundle and the islands bootstrap each
	 * carry a copy of this module, and the copy that defined the custom
	 * element looked in its own, empty store. */
	test('content lifted by one copy of the module is found by another', async () => {
		const second: typeof import('../../../src/client/islandSlots') =
			await import(
				`../../../src/client/islandSlots.ts?copy=${Date.now()}`
			);
		const element = island(SERVER_MARKUP);
		liftIslandSlots(element);

		const slot = element.querySelector('absolute-slot');
		if (!slot) throw new Error('no slot');
		second.restoreIslandSlots(element);

		expect(slot.querySelector('#a')?.textContent).toBe('A');
	});
});

/* A refresh morphs the page to the server's new HTML. It leaves an island
 * to its framework, but the island's slot content is the server's. */
describe('refreshing a page with an island’s slots', () => {
	const NEW_PAGE = `<div data-island="true"><div><absolute-slot name="first"><p id="a">A2</p></absolute-slot></div><template data-absolute-slot="later"><p id="b">B2</p></template></div>`;

	test('changes the slot on screen in place, and the one held', () => {
		document.body.innerHTML = '';
		const element = island(SERVER_MARKUP);
		hydrateAroundIslandSlots(element, () => undefined);
		const shown = element.querySelector('#a');

		const next = new DOMParser().parseFromString(
			`<html><body>${NEW_PAGE}</body></html>`,
			'text/html'
		);
		morphBody(next);

		// The same node, its text changed: whatever was attached stays.
		expect(element.querySelector('#a')).toBe(shown);
		expect(shown?.textContent).toBe('A2');
		// The held slot shows its new content once the island renders it.
		const later = document.createElement('absolute-slot');
		later.setAttribute('name', 'later');
		element.firstElementChild?.append(later);
		expect(later.querySelector('#b')?.textContent).toBe('B2');
	});

	test('an island it never lifted from is left alone', () => {
		const element = island('<p>own</p>');
		const next = document.createElement('div');
		next.innerHTML = '<absolute-slot name="x"><p>new</p></absolute-slot>';
		morphIslandSlots(element, next, () => {
			throw new Error('should not morph');
		});

		expect(element.innerHTML).toBe('<p>own</p>');
	});
});

/* A page that hydrates refreshes from new props; its islands' slot
 * content is server-rendered, so only that is brought up to date from the
 * page's HTML, and only when the islands pair up. */
describe('refreshing only the content in islands’ slots', () => {
	const PAGE = (text: string, component = 'Tabs') =>
		`<html><body><main>PAGE ${text}</main><div data-island="true" data-framework="svelte" data-component="${component}"><div><absolute-slot name="first"><p id="a">${text}</p></absolute-slot></div></div></body></html>`;
	const parse = (html: string) =>
		new DOMParser().parseFromString(html, 'text/html');

	test('changes the slot content and nothing outside the islands', () => {
		document.body.innerHTML = parse(PAGE('old')).body.innerHTML;
		const marker = document.querySelector('[data-island="true"]');
		if (!marker) throw new Error('no island');
		hydrateAroundIslandSlots(marker, () => undefined);
		const shown = document.getElementById('a');

		expect(morphIslandSlotsFrom(parse(PAGE('new')))).toBe(true);
		expect(document.getElementById('a')).toBe(shown);
		expect(shown?.textContent).toBe('new');
		// The page's own markup is its framework's, refreshed from props.
		expect(document.querySelector('main')?.textContent).toBe('PAGE old');
	});

	test('leaves everything when the islands do not pair up', () => {
		document.body.innerHTML = parse(PAGE('old')).body.innerHTML;
		const marker = document.querySelector('[data-island="true"]');
		if (!marker) throw new Error('no island');
		hydrateAroundIslandSlots(marker, () => undefined);

		expect(morphIslandSlotsFrom(parse(PAGE('new', 'Other')))).toBe(false);
		expect(document.getElementById('a')?.textContent).toBe('old');
	});
});
