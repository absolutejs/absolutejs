import { describe, expect, test } from 'bun:test';
import type { IslandHydrate } from '../../../types/island';
import { normalizeRuntimeIslandRenderProps } from '../../../src/core/normalizeIslandProps';
import {
	isIslandHydrate,
	isIslandHydrateMode
} from '../../../src/core/islandHydrateMode';

const render = (hydrate: unknown) =>
	normalizeRuntimeIslandRenderProps({
		component: 'Counter',
		framework: 'vue',
		hydrate,
		props: {}
	});

describe('island hydrate strategies', () => {
	test('every strategy an author can write is accepted where props are validated', () => {
		const strategies: IslandHydrate[] = [
			'load',
			'idle',
			'visible',
			'interaction',
			'never',
			{ media: '(min-width: 48rem)' }
		];
		for (const hydrate of strategies) {
			expect(render(hydrate).hydrate).toEqual(hydrate);
		}
	});

	test('`none` is gone: it is `never` now', () => {
		expect(() => render('none')).toThrow(
			'Unknown island hydrate mode: "none".'
		);
	});

	test('`media` alone is a markup word, not something an author writes', () => {
		expect(isIslandHydrateMode('media')).toBe(true);
		expect(isIslandHydrate('media')).toBe(false);
		expect(isIslandHydrate({ media: 1 })).toBe(false);
	});
});
