/* `next/cache` for a converted app. Pages render on each request, and
 * `unstable_cache` runs the function it wraps. Inside a server action
 * called from the browser, revalidating tells the caller to refresh the
 * page in place (serverActions.ts). `cacheTag` declares the page's tags as
 * AbsoluteJS's own does, so with live pages on (`live: true`) revalidating
 * a tag or a path also refreshes every other open page showing it
 * (core/livePages.ts). */

import { cacheTag as declareCacheTag } from '../core/cacheTags';
import { publishLivePath, publishLiveTags } from '../core/livePages';
import { NEXT_ACTION_SCOPE } from './actionProtocol';

const markRevalidated = () => {
	const mark: unknown = Reflect.get(globalThis, NEXT_ACTION_SCOPE);
	if (typeof mark === 'function') mark();
};

export const revalidatePath = (path: string, _type?: 'layout' | 'page') => {
	publishLivePath(path);
	markRevalidated();
};
export const revalidateTag = (tag: string, _profile?: unknown) => {
	publishLiveTags(tag);
	markRevalidated();
};
export const updateTag = (tag: string) => {
	publishLiveTags(tag);
	markRevalidated();
};
export const refresh = () => markRevalidated();
export const cacheTag = (...tags: string[]) => declareCacheTag(...tags);
export const cacheLife = (_profile: unknown) => undefined;
export const unstable_noStore = () => undefined;
export const unstable_cacheTag = cacheTag;
export const unstable_cacheLife = cacheLife;
export const unstable_cache =
	<Args extends unknown[], Result>(
		callback: (...args: Args) => Promise<Result>,
		_keyParts?: string[],
		_options?: { revalidate?: number | false; tags?: string[] }
	) =>
	(...args: Args) =>
		callback(...args);
