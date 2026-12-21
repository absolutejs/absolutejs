import type {
	GuardCacheOptions,
	NavigationContext,
	RouteGuard,
	RouteGuardResult
} from '../../../types/svelteRouter';

/* A guard that checks something slow (a session lookup, a permissions
 * request) runs before every navigation onto its route. `cachedGuard`
 * remembers its decision per address for a while, in the browser only:
 * the server render is one request, and a decision kept there would be
 * shared between visitors. */

type CacheEntry =
	| { at: number; result: RouteGuardResult; thrown: false }
	| { at: number; error: unknown; thrown: true };

const DEFAULT_TTL_MS = 60_000;
const caches = new Set<Map<string, CacheEntry>>();

const defaultKey = (navigation: NavigationContext) =>
	`${navigation.to.pathname}${navigation.to.search}`;

const isRedirectTarget = (value: unknown) =>
	typeof value === 'object' &&
	value !== null &&
	'redirect' in value &&
	typeof value.redirect === 'string';

/* Runs the guard and hands its decision to `keep`: a returned result, or
 * a thrown redirect. Any other error is rethrown and not kept. */
const runAndRemember = async (
	guard: RouteGuard,
	navigation: NavigationContext,
	keep: (entry: CacheEntry) => void
) => {
	try {
		const result = await guard(navigation);
		keep({ at: Date.now(), result, thrown: false });

		return result;
	} catch (error) {
		if (isRedirectTarget(error))
			keep({ at: Date.now(), error, thrown: true });
		throw error;
	}
};

/**
 * Wrap a guard so its decision for an address is reused for `ttl`
 * milliseconds (default 60 s) instead of running it again:
 *
 *   guard={cachedGuard(async () => {
 *     if (!(await session())) return '/login';
 *   }, { ttl: 30_000 })}
 *
 * Decisions are keyed by the target's path and query; pass `key` to key
 * them otherwise (`() => 'session'` shares one decision for every
 * address). A redirect thrown with `redirect()` is remembered like one
 * returned; any other error is not, so a failed check runs again.
 * Browser only: during the server render the guard always runs. Call
 * `invalidateGuards()` when what the guards check changes (sign-in,
 * sign-out).
 */
export const cachedGuard = (
	guard: RouteGuard,
	options: GuardCacheOptions = {}
) => {
	const ttl = options.ttl ?? DEFAULT_TTL_MS;
	const keyOf = options.key ?? defaultKey;
	const store = new Map<string, CacheEntry>();
	caches.add(store);

	return async (navigation: NavigationContext) => {
		if (typeof window === 'undefined' || navigation.request !== undefined) {
			return guard(navigation);
		}
		const key = keyOf(navigation);
		const hit = store.get(key);
		if (hit && Date.now() - hit.at < ttl) {
			if (hit.thrown) throw hit.error;

			return hit.result;
		}
		store.delete(key);

		return runAndRemember(guard, navigation, (entry) => {
			store.set(key, entry);
		});
	};
};

/** Forget every decision `cachedGuard` has kept, so each guard runs
 *  again on its next navigation. */
export const invalidateGuards = () => {
	for (const store of caches) store.clear();
};
