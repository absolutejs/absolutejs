import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"Links are checked against every route the app serves, in every framework. The route map is taken from the app's own Elysia type (as Eden does), so plugin prefixes and groups are included: `absolute dev`, `build` and `typecheck` register the server entry's exported app (or `export type App = typeof app`) as `AbsoluteRegister` in the generated route map, and an app can register one by hand. React's and Vue's `<Link href>`, Svelte's `<Link to>` and Angular's `[absLink]` take a `RouteHref` (a path a route serves, with any search and hash, another site, or a `#hash`), and a dead link is a type error under each framework's checker. `route()` returns a `RouteHref`, accepts Elysia's `*` wildcard, and takes `{ query, hash }` after the params, with `query` typed from the route's Elysia `query` schema. Until an app is registered, `RouteHref` is any string.",
	symbols: [
		'AbsoluteLinkDirective',
		'AbsoluteRegister',
		'AbsoluteRoutePath',
		'Link',
		'LinkProps',
		'RegisteredRoutePath',
		'RouteFunction',
		'RouteHref',
		'RouteOptions',
		'RouteParamsArgs',
		'RouteQueryValue',
		'route'
	]
};
