import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'removed',
	migration: {
		instruction:
			"Move RSC pages to classic React pages or file routes (an async page's awaits go into the route's load), render pages that need no JavaScript with client: 'none', turn 'use client' components into islands (islands with slots for ones wrapping server content), and turn server actions into form actions. Remove reactServerComponentsDirectory from absolute.config.ts and uninstall react-server-dom-webpack.",
		manual: true
	},
	summary:
		"Remove React Server Components: the reactServerComponentsDirectory config key, handleReactServerPageRequest, reactServerFileRoute and its route types, RSC file routes, server actions (POST /__absolute/action), the RSC build pass and its CSS linking, and the optional react-server-dom-webpack peer. AbsoluteJS will not have RSC; islands with slots, client: 'none' pages, form actions and streaming slots replace it. See docs/WHY_NO_RSC.md",
	symbols: [
		'handleReactServerPageRequest',
		'reactServerFileRoute',
		'ReactServerRouteProps',
		'ReactServerLayoutProps',
		'ReactServerSearchParams',
		'AwaitableProps'
	]
};
