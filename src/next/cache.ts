/* `next/cache` for a converted app. Pages render on each request, so
 * there is nothing to revalidate: the calls do nothing, and
 * `unstable_cache` runs the function it wraps. */

export const revalidatePath = (_path: string, _type?: 'layout' | 'page') =>
	undefined;
export const revalidateTag = (_tag: string, _profile?: unknown) => undefined;
export const updateTag = (_tag: string) => undefined;
export const refresh = () => undefined;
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
