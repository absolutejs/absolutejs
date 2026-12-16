import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"In a converted Next.js app, `next/cache`'s `cacheTag` (and `unstable_cacheTag`) declares the page's tags as AbsoluteJS's `cacheTag` does, rather than doing nothing, and `revalidateTag`, `updateTag` and `revalidatePath` also refresh every other open page that shows the data when live pages are on (`live: true`).",
	symbols: [
		'cacheTag',
		'revalidatePath',
		'revalidateTag',
		'unstable_cacheTag',
		'updateTag'
	]
};
