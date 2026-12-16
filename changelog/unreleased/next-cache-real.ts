import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"In a converted Next.js app, `next/cache`'s `unstable_cache` caches (it is `cached()`, keyed on its key parts and the function's source, with its `tags` and `revalidate`), `cacheLife` sets how long the value inside it is kept, and `revalidateTag`, `updateTag` and `revalidatePath` drop cached values and re-render pre-rendered pages as AbsoluteJS's do. Before, `unstable_cache` ran the function every time and `cacheLife` did nothing.",
	symbols: ['cacheLife', 'unstable_cache', 'unstable_cacheLife']
};
