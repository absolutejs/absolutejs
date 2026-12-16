import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"A page that throws Elysia's `NotFound` while it renders, before its first byte is sent, now answers with the not-found page (the route's own, for a file route) instead of a 500, in React, Svelte, Vue and Angular — and so does Next's `notFound()` from `@absolutejs/absolute/next/navigation`, whose `redirect()` and `permanentRedirect()` answer with a 307 or 308. What lets a converted Next.js page that renders on the server only keep calling them from its own async components.",
	symbols: ['NextNavigationSignal']
};
