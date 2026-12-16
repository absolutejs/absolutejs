import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"A file route's server module can `export const client = 'none'`, in React, Svelte, Vue and Angular: the page is rendered on the server and sent with no JavaScript of its own, as a page handler's `client: 'none'` does — no hydration, no page bundle built — while its islands still hydrate and its forms still post. For pages that are content, the shape a React Server Component page has. The build reads it from the source, so it is written as the literal; another form of `client`, `client` on an HTML or HTMX route, and `client = 'none'` beside `ssr = false` are each reported.",
	symbols: [
		'FileRouteDefinition',
		'FileRouteRenderInput',
		'FileRouteServerModule'
	]
};
