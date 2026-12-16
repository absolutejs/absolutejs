import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"A converted Next.js app's server actions keep what JSON cannot hold in arguments, results, bound arguments and captured values (`undefined`, `Date`, `Map`, `Set`, `BigInt`, `NaN`, `URL`, `RegExp`, typed arrays, and files as arguments); an inline action's captured values are encrypted with a key from `ABSOLUTE_SECRET` rather than only signed, so the page cannot read them; and a page's actions run one at a time in the order called, as in Next.",
	symbols: ['nextServerActions']
};
