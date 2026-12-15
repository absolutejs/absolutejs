import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	detail: "FileRouteFramework gains 'react-server', ConventionsMap a 'react-server' entry for those route folders' conventions, and FileRouteRenderInput an optional params (the request's route params, which an RSC route passes to its page and layouts).",
	kind: 'added',
	summary:
		'File routes can be React Server Components pages: with fileRoutes on, files under <reactServerComponentsDirectory>/routes are served as RSC file routes, with async pages, nested server layouts (the root one renders <html>), [param]/[...rest]/(group) segments, the co-located .server.ts load/beforeHandle/entries, folder error and not-found pages, and Next App Router params/searchParams that work awaited or read directly.',
	symbols: [
		'reactServerFileRoute',
		'FileRouteFramework',
		'FileRouteRenderInput',
		'ConventionsMap'
	]
};
