import { describe, expect, test } from 'bun:test';
import { fillIslandSlots } from '../../../src/core/islandSlots';
import { isAbsoluteCustomElement } from '../../../src/utils/vueCustomElements';

/* The server half of islands with server-rendered children: each slot's
 * HTML goes inside the island's matching `<absolute-slot>` element. */

describe('filling an island’s slots', () => {
	test('puts each slot’s HTML inside its element, whatever else the element carries', () => {
		const island =
			'<div><absolute-slot name="first"></absolute-slot>' +
			'<absolute-slot _ngcontent-ng-c1="" hidden="" name="second" class="x"></absolute-slot></div>';

		expect(
			fillIslandSlots(island, { first: '<p>A</p>', second: '<p>B</p>' })
		).toBe(
			'<div><absolute-slot name="first"><p>A</p></absolute-slot>' +
				'<absolute-slot _ngcontent-ng-c1="" hidden="" name="second" class="x"><p>B</p></absolute-slot></div>'
		);
	});

	test('keeps a slot the island does not render yet in an inert template', () => {
		expect(
			fillIslandSlots(
				'<div><absolute-slot name="first"></absolute-slot></div>',
				{
					first: '<p>A</p>',
					later: '<p>B</p>'
				}
			)
		).toBe(
			'<div><absolute-slot name="first"><p>A</p></absolute-slot></div>' +
				'<template data-absolute-slot="later"><p>B</p></template>'
		);
	});

	test('places content literally, even when it looks like a replacement pattern', () => {
		expect(
			fillIslandSlots('<absolute-slot name="a"></absolute-slot>', {
				a: "<p>$& $1 $' cost</p>"
			})
		).toBe('<absolute-slot name="a"><p>$& $1 $\' cost</p></absolute-slot>');
	});

	test('matches a slot by its whole name', () => {
		expect(
			fillIslandSlots(
				'<absolute-slot name="tab.1"></absolute-slot><absolute-slot name="tab"></absolute-slot>',
				{ tab: 'T' }
			)
		).toBe(
			'<absolute-slot name="tab.1"></absolute-slot><absolute-slot name="tab">T</absolute-slot>'
		);
	});
});

describe('Vue’s compiler', () => {
	/* Vue resolves a hyphenated tag as a component, and on the server an
	 * unresolved one rendered as an empty comment: the slot's content was
	 * lost. */
	test('leaves the framework’s custom elements as elements', () => {
		expect(isAbsoluteCustomElement('absolute-slot')).toBe(true);
		expect(isAbsoluteCustomElement('absolute-island')).toBe(true);
		expect(isAbsoluteCustomElement('my-widget')).toBe(false);
	});
});
