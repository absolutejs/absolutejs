import { describe, expect, test } from 'bun:test';
import {
	lowerIslandElements,
	withoutIslandSlotChildren
} from '../../../src/core/islandElements';

type LowerOptions = Parameters<typeof lowerIslandElements>[1];

/* `<absolute-island>` elements in finished HTML, lowered with their slot
 * content. A stand-in renders each island as a marker holding the
 * component's empty slots, the way a real island's markup does. */

const SLOTS_OF: Record<string, string[]> = {
	Inner: ['inner'],
	Tabs: ['first', 'second']
};

const options: LowerOptions = {
	islandTags: ['absolute-island', 'island'],
	parse: (attributes) => {
		const component = /component="([^"]*)"/.exec(attributes)?.[1];

		return component ? { component, framework: 'svelte', props: {} } : null;
	},
	render: async ({ component }) => ({
		attributes: { 'data-component': component, 'data-island': 'true' },
		html: (SLOTS_OF[component] ?? [])
			.map((name) => `<absolute-slot name="${name}"></absolute-slot>`)
			.join('')
	})
};

describe('lowering island elements', () => {
	test('places each declared slot’s content in the island’s matching slot', async () => {
		const html = await lowerIslandElements(
			'<main><absolute-island component="Tabs">' +
				'<absolute-slot name="second"><p>B</p></absolute-slot>' +
				'<absolute-slot name="first"><p>A</p></absolute-slot>' +
				'</absolute-island></main>',
			options
		);

		expect(html).toBe(
			'<main><div data-component="Tabs" data-island="true">' +
				'<absolute-slot name="first"><p>A</p></absolute-slot>' +
				'<absolute-slot name="second"><p>B</p></absolute-slot></div></main>'
		);
	});

	/* A lazy pattern ended the outer element at the inner one's closing
	 * tag. */
	test('lowers an island inside another island’s slot content, by nesting', async () => {
		const html = await lowerIslandElements(
			'<absolute-island component="Tabs">' +
				'<absolute-slot name="first">' +
				'<absolute-island component="Inner"><absolute-slot name="inner">I</absolute-slot></absolute-island>' +
				'</absolute-slot>' +
				'<absolute-slot name="second">after</absolute-slot>' +
				'</absolute-island><p>tail</p>',
			options
		);

		expect(html).toBe(
			'<div data-component="Tabs" data-island="true"><absolute-slot name="first">' +
				'<div data-component="Inner" data-island="true"><absolute-slot name="inner">I</absolute-slot></div>' +
				'</absolute-slot><absolute-slot name="second">after</absolute-slot></div><p>tail</p>'
		);
	});

	test('self-closing and `<island>` elements, and islands with no slots', async () => {
		const html = await lowerIslandElements(
			'<island component="Inner" /><absolute-island component="Tabs"></absolute-island>',
			options
		);

		expect(html).toBe(
			'<div data-component="Inner" data-island="true"><absolute-slot name="inner"></absolute-slot></div>' +
				'<div data-component="Tabs" data-island="true"><absolute-slot name="first"></absolute-slot><absolute-slot name="second"></absolute-slot></div>'
		);
	});

	test('a slot the island does not render travels in a template', async () => {
		const html = await lowerIslandElements(
			'<absolute-island component="Inner"><absolute-slot name="later">L</absolute-slot></absolute-island>',
			options
		);

		// Inside the marker, where the runtime looks for it.
		expect(html).toEndWith(
			'<template data-absolute-slot="later">L</template></div>'
		);
	});

	test('an element it cannot read is left as it is', async () => {
		const source =
			'<absolute-island><absolute-slot name="x">X</absolute-slot></absolute-island>';

		expect(await lowerIslandElements(source, options)).toBe(source);
	});
});

describe('withoutIslandSlotChildren', () => {
	/* A deferred island's fallback is its content minus its slots; a slot
	 * inside a nested island belongs to that island and stays. */
	test('drops the slot children and keeps the rest, nested islands whole', () => {
		const inner =
			'<p>wait</p><absolute-slot name="a"><absolute-island component="Inner"><absolute-slot name="inner">I</absolute-slot></absolute-island></absolute-slot><absolute-island component="Inner"><absolute-slot name="inner">kept</absolute-slot></absolute-island>';

		expect(withoutIslandSlotChildren(inner, ['absolute-island'])).toBe(
			'<p>wait</p><absolute-island component="Inner"><absolute-slot name="inner">kept</absolute-slot></absolute-island>'
		);
	});
});
