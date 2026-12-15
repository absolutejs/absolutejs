import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"<Hydrate never> for React, Vue and Svelte: part of a page that is server-rendered and never hydrated. Its children's code is left out of the browser build, islands inside still hydrate, and when the page gets new data the rest keeps its state while the region is rendered again on the server",
	symbols: ['Hydrate', 'HydrateProps', 'AbsoluteRouteDataEnvelope']
};
