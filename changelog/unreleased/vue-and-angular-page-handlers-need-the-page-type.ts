import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'breaking',
	migration: {
		instruction:
			"Give each `handleVuePageRequest` the page — `handleVuePageRequest<typeof Page>({ … })` with `import type Page from './pages/Page.vue'`, or pass `Page` — and each `handleAngularPageRequest` its request context type — `handleAngularPageRequest<Page.Context>({ … })`, or `handleAngularPageRequest<NoRequestContext>({ … })` for a page that reads none. A call without one is a type error that says so.",
		manual: true
	},
	summary:
		"`handleVuePageRequest` and `handleAngularPageRequest` need the page's type, as `handleSveltePageRequest` does: without one there was nothing to check `props` or `requestContext` against, and any value passed",
	symbols: [
		'handleAngularPageRequest',
		'handleVuePageRequest',
		'NoRequestContext',
		'PageTypeRequired'
	]
};
