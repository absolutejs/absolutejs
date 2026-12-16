import { describe, expect, test } from 'bun:test';
import { extractDynamicIslands } from '../../../src/build/staticIslandPages';
import {
	decodePartialHoleIslands,
	decodePartialHoles,
	encodePartialHoleSlots
} from '../../../src/core/partialPrerender';
import type { StreamingSlot } from '../../../src/utils/streamingSlots';

/* `<absolute-island dynamic>` on an HTML page: a hole, not baked in. */

const cart = `<absolute-island dynamic id="cart" framework="react" component="Cart" props='{"items":1}'><p>loading</p></absolute-island>`;

describe('a dynamic island', () => {
	test('becomes a hole placeholder and a slot that renders the island', () => {
		const { html, slots } = extractDynamicIslands(
			`<main><h1>Shop</h1>${cart}</main>`
		);

		expect(html).toContain('<h1>Shop</h1>');
		expect(html).toContain('id="cart"');
		expect(html).toContain('<p>loading</p>');
		expect(html).not.toContain('absolute-island');
		expect(slots).toHaveLength(1);
		expect(slots[0]).toMatchObject({
			dynamic: true,
			fallbackHtml: '<p>loading</p>',
			id: 'cart',
			island: { component: 'Cart', framework: 'react', hydrate: 'load' }
		});
	});

	test('leaves an ordinary island alone', () => {
		const plain =
			'<absolute-island framework="react" component="Cart"></absolute-island>';

		expect(extractDynamicIslands(plain)).toEqual({
			html: plain,
			slots: []
		});
	});

	test('needs an id: it names the hole', () => {
		expect(() =>
			extractDynamicIslands(
				'<absolute-island dynamic framework="react" component="Cart"></absolute-island>'
			)
		).toThrow('needs framework, component and id');
	});

	test('takes no slot content: its content is the fallback', () => {
		expect(() =>
			extractDynamicIslands(
				'<absolute-island dynamic id="x" framework="react" component="Cart"><absolute-slot name="a">a</absolute-slot></absolute-island>'
			)
		).toThrow('<absolute-slot>');
	});
});

describe("a shell's holes", () => {
	const slots: StreamingSlot[] = [
		{ dynamic: true, id: 'plain, odd id', resolve: () => '' },
		{
			dynamic: true,
			id: 'cart',
			island: { component: 'Cart', framework: 'react', hydrate: 'idle' },
			resolve: () => ''
		}
	];

	test('carry the island each island hole renders', () => {
		const encoded = encodePartialHoleSlots(slots);

		expect(decodePartialHoles(encoded)).toEqual(['plain, odd id', 'cart']);
		expect([...decodePartialHoleIslands(encoded)]).toEqual([
			['cart', { component: 'Cart', framework: 'react', hydrate: 'idle' }]
		]);
	});

	test('read as before when written before islands were', () => {
		expect(decodePartialHoles('a,b%2Cc')).toEqual(['a', 'b,c']);
		expect(decodePartialHoleIslands('a,b').size).toBe(0);
	});
});
