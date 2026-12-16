import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"A converted Next.js app's `cookies()` (`@absolutejs/absolute/next/headers`) sets and deletes in a server action or a route handler: each change is a `Set-Cookie` on the answer, through a redirect too, and reads after it see it. Outside one, `set` and `delete` throw, as in Next.",
	symbols: ['cookies']
};
