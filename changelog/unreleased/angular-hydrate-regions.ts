import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'Angular `@defer (hydrate never)` blocks are `<Hydrate never>` regions: when the page gets new data in place (a refresh, a live update, or a navigation to the same page), the block is rendered again on the server and its markup replaced, as in React, Svelte and Vue. Before, the block kept its first markup. Also, regions are now read from an uncompressed render, so a page that is not streamed sends its regions rather than none.',
	symbols: []
};
