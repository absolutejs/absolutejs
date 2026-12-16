import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"`cached(fn, { tags, revalidate, key })` keeps a function's result across requests, keyed on its arguments, until a tag it carries is revalidated (tags from the option or `cacheTag()` inside it) or `revalidate` seconds pass (`cacheLife()` inside it overrides). A page that reads a cached value carries its tags, so one `revalidateTag()` drops the data, re-renders pre-rendered pages and refreshes open live pages. Calls in flight are shared; a value computed across a revalidation of its tags is not kept. Kept in memory per instance; revalidations reach every instance: clustered workers through a relay `absolute start` sets up, machines through `connectInstanceBus(bus)` with a channel bus from `@absolutejs/sync-bus-pg` (Postgres LISTEN/NOTIFY) or any `{ publish, subscribe }`, which carries live-page events too. `registerDataCacheStore(blobStore)` shares values through any `@absolutejs/blob` store (S3, R2, disk), validated by per-tag ids rather than clocks. The dev toolbar has a Cache tab: the page's tags, its cached reads (kept or computed), what it read from the request, how production renders it and why, and the calls that bring it up to date.",
	symbols: [
		'AbsoluteRequestStore',
		'CachedOptions',
		'CacheLifeProfile',
		'DataCacheBlobStore',
		'DataCacheStoreOptions',
		'InstanceBus',
		'WorkerBusMessage',
		'cacheLife',
		'cached',
		'connectInstanceBus',
		'registerDataCacheStore',
		'revalidateTag'
	]
};
