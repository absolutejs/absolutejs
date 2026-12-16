/* `next/cache` for a converted app. Pages render on each request, so
 * there is nothing to revalidate, and `unstable_cache` runs the function
 * it wraps. Inside a server action called from the browser, revalidating
 * tells the caller to refresh the page in place (serverActions.ts). */

import { NEXT_ACTION_SCOPE } from './actionProtocol';

const markRevalidated = () => {
	const mark: unknown = Reflect.get(globalThis, NEXT_ACTION_SCOPE);
	if (typeof mark === 'function') mark();
};

export const revalidatePath = (_path: string, _type?: 'layout' | 'page') =>
	markRevalidated();
export const revalidateTag = (_tag: string, _profile?: unknown) =>
	markRevalidated();
export const updateTag = (_tag: string) => markRevalidated();
export const refresh = () => markRevalidated();
export const cacheTag = (..._tags: string[]) => undefined;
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
