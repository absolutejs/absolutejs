import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"The Next.js App Router conversion no longer stops at a route it can't make a plain page of (an async component below the page, an async layout, an async page whose awaits can't move to `load`): the route renders on the server only (`export const client = 'none'`), keeping its server components as they were, and the `'use client'` components it renders become islands — a generated `.island` module beside each, typed as the original, registered in a generated island registry — with JSX props such as `children` passed as slots. `@absolutejs/absolute/next` gains `nextServerOnlyLoad`, and `@absolutejs/absolute/next/island` holds `nextIsland` and `nextIslandComponent`, which the generated modules use."
};
