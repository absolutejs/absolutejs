import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'breaking',
	migration: {
		instruction:
			'Replace hydrate="none" / hydrate: \'none\' on an island with hydrate="never" / hydrate: \'never\'.',
		manual: true
	},
	summary:
		'Islands: the hydrate strategy that keeps an island server-only is `never` (was `none`), the word Astro, Angular and others use; `none` is no longer accepted',
	symbols: ['IslandHydrateMode', 'IslandHydrate']
};
