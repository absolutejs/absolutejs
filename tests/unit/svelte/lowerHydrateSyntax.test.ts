import { describe, expect, test } from 'bun:test';
import { extractRegionHtml } from '../../../src/core/hydrateRegion';
import { lowerSvelteHydrateSyntax } from '../../../src/svelte/lowerHydrateSyntax';

const REGION = '<div data-absolute-region="never" style="display: contents">';

describe('<Hydrate never> in Svelte', () => {
	const page =
		'<main><Hydrate never><Report {version} /><p>two</p></Hydrate><p>after</p></main>';

	test('the server compile gets the children inside the region', () => {
		expect(lowerSvelteHydrateSyntax(page, 'server').code).toBe(
			`<main>${REGION}<Report {version} /><p>two</p></div><p>after</p></main>`
		);
	});

	test('the browser compile gets the region empty', () => {
		expect(lowerSvelteHydrateSyntax(page, 'client').code).toBe(
			`<main>${REGION}</div><p>after</p></main>`
		);
	});

	test('a region inside a region is lowered on the server and gone in the browser', () => {
		const nested =
			'<Hydrate never><Hydrate never><b /></Hydrate></Hydrate>';
		expect(lowerSvelteHydrateSyntax(nested, 'server').code).toBe(
			`${REGION}${REGION}<b /></div></div>`
		);
		expect(lowerSvelteHydrateSyntax(nested, 'client').code).toBe(
			`${REGION}</div>`
		);
	});

	test('a file without the tag is left alone', () => {
		expect(lowerSvelteHydrateSyntax('<p>plain</p>', 'client')).toEqual({
			code: '<p>plain</p>',
			transformed: false
		});
	});
});

describe('extractRegionHtml', () => {
	test('outermost regions, in order, with their inner divs intact', () => {
		const html = `<body><div data-absolute-region="never" style="display:contents"><!--$--><div><p>a</p></div><!--/$--></div><p>between</p><div data-absolute-region="never"><div data-absolute-region="never">inner</div></div></body>`;
		expect(extractRegionHtml(html)).toEqual([
			'<!--$--><div><p>a</p></div><!--/$-->',
			'<div data-absolute-region="never">inner</div>'
		]);
	});
});
