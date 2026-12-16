import { AsyncLocalStorage } from 'node:async_hooks';

/* The `cached()` call being computed, if any (dataCache.ts). Its own
 * module, because `cacheTag()` (cacheTags.ts) reads it and the data cache
 * calls `cacheTag()`.
 *
 * Inside a cached function, `cacheTag()` and `cacheLife()` describe the
 * value being computed: its tags, and how long it may be kept. */

export type CacheScope = {
	/** Seconds the value may be kept; set by `cacheLife()`. */
	life?: number | false;
	tags: Set<string>;
};

const SCOPE_KEY = Symbol.for('absolutejs.cacheScope');

const isStorage = (value: unknown): value is AsyncLocalStorage<CacheScope> =>
	value instanceof AsyncLocalStorage;

const storage = () => {
	const existing: unknown = Reflect.get(globalThis, SCOPE_KEY);
	if (isStorage(existing)) return existing;
	const created = new AsyncLocalStorage<CacheScope>();
	Reflect.set(globalThis, SCOPE_KEY, created);

	return created;
};

/** @internal The value being computed, inside `cached()`. */
export const currentCacheScope = () => storage().getStore();

/** @internal Computes inside a scope of its own. */
export const runInCacheScope = <Result>(
	scope: CacheScope,
	compute: () => Result
) => storage().run(scope, compute);
