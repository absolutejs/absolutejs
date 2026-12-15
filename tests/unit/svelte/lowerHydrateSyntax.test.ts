import { describe, expect, test } from 'bun:test';
import { extractRegionHtml } from '../../../src/core/hydrateRegion';
import { lowerSvelteHydrateSyntax } from '../../../src/svelte/lowerHydrateSyntax';

const REGION =
	'<absolute-region data-absolute-region="never" style="display: contents">';
const END = '</absolute-region>';

describe('<Hydrate never> in Svelte', () => {
	const page =
		'<main><Hydrate never><Report {version} /><p>two</p></Hydrate><p>after</p></main>';

	test('the server compile gets the children inside the region', () => {
		expect(lowerSvelteHydrateSyntax(page, 'server').code).toBe(
			`<main>${REGION}<Report {version} /><p>two</p>${END}<p>after</p></main>`
		);
	});

	test('the browser compile gets the region empty', () => {
		expect(lowerSvelteHydrateSyntax(page, 'client').code).toBe(
			`<main>${REGION}${END}<p>after</p></main>`
		);
	});

	test('a region inside a region is lowered on the server and gone in the browser', () => {
		const nested =
			'<Hydrate never><Hydrate never><b /></Hydrate></Hydrate>';
		expect(lowerSvelteHydrateSyntax(nested, 'server').code).toBe(
			`${REGION}${REGION}<b />${END}${END}`
		);
		expect(lowerSvelteHydrateSyntax(nested, 'client').code).toBe(
			`${REGION}${END}`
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
		const html = `<body><absolute-region data-absolute-region="never" style="display:contents"><!--$--><div><p>a</p></div><!--/$--></absolute-region><p>between</p><absolute-region data-absolute-region="never"><absolute-region data-absolute-region="never">inner</absolute-region></absolute-region></body>`;
		expect(extractRegionHtml(html)).toEqual([
			'<!--$--><div><p>a</p></div><!--/$-->',
			'<absolute-region data-absolute-region="never">inner</absolute-region>'
		]);
	});
});
