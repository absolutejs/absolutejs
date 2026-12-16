/* `next/cache` for a converted app, on AbsoluteJS's one cache model.
 *
 * `unstable_cache` is `cached()` (core/dataCache.ts), keyed as Next keys
 * it, on its key parts and the function's source. `cacheTag` and
 * `cacheLife` inside it describe the cached value, and on a page declare
 * the page's tags. `revalidateTag`, `updateTag` and `revalidatePath` are
 * AbsoluteJS's: cached values carrying the tag are dropped, pre-rendered
 * pages re-rendered, and with live pages on (`live: true`) every open page
 * showing the data refreshes (core/livePages.ts). Inside a server action
 * called from the browser, revalidating also tells the caller to refresh
 * its page in place (serverActions.ts). */

import { createHash } from 'node:crypto';
import { cacheTag as declareCacheTag } from '../core/cacheTags';
import {
	cached,
	cacheLife as declareCacheLife,
	type CacheLifeProfile
} from '../core/dataCache';
import {
	revalidatePath as revalidateAbsolutePath,
	revalidateTag as revalidateAbsoluteTag
} from '../core/revalidate';
import { NEXT_ACTION_SCOPE } from './actionProtocol';

const KEY_HASH_LENGTH = 16;

const markRevalidated = () => {
	const mark: unknown = Reflect.get(globalThis, NEXT_ACTION_SCOPE);
	if (typeof mark === 'function') mark();
};

/* Next's are synchronous; the cached values are dropped before the
 * re-render they start, and a failed re-render keeps the previous page,
 * as AbsoluteJS's do. */
const background = (work: Promise<unknown>) => {
	void work.catch(() => undefined);
};

export const revalidatePath = (path: string, _type?: 'layout' | 'page') => {
	background(revalidateAbsolutePath(path));
	markRevalidated();
};
export const revalidateTag = (tag: string, _profile?: unknown) => {
	background(revalidateAbsoluteTag(tag));
	markRevalidated();
};
export const updateTag = (tag: string) => {
	background(revalidateAbsoluteTag(tag));
	markRevalidated();
};
export const refresh = () => markRevalidated();
export const cacheTag = (...tags: string[]) => declareCacheTag(...tags);
export const cacheLife = (
	profile:
		| CacheLifeProfile
		| { expire?: number; revalidate?: number; stale?: number }
) => declareCacheLife(profile);
export const unstable_noStore = () => undefined;
export const unstable_cacheTag = cacheTag;
export const unstable_cacheLife = cacheLife;
export const unstable_cache = <Args extends unknown[], Result>(
	callback: (...args: Args) => Promise<Result>,
	keyParts?: string[],
	options?: { revalidate?: number | false; tags?: string[] }
) =>
	cached(callback, {
		// Next keys on the function's source and the key parts.
		key:
			keyParts && keyParts.length > 0
				? `next:${createHash('sha256')
						.update(JSON.stringify([callback.toString(), keyParts]))
						.digest('hex')
						.slice(0, KEY_HASH_LENGTH)}`
				: undefined,
		revalidate: options?.revalidate,
		tags: options?.tags
	});
