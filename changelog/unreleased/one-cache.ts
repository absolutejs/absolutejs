import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"`cached(fn, { tags, revalidate, key })` keeps a function's result across requests, keyed on its arguments, until a tag it carries is revalidated (tags from the option or `cacheTag()` inside it) or `revalidate` seconds pass (`cacheLife()` inside it overrides). A page that reads a cached value carries its tags, so one `revalidateTag()` drops the data, re-renders pre-rendered pages and refreshes open live pages. Calls in flight are shared; a value computed across a revalidation of its tags is not kept. In memory per process by default; `registerDataCacheStore(redisDataCacheStore(client))` keeps values in Redis for several machines. On a clustered server, `absolute start` relays revalidations between workers, so cached values and live pages stay in step on every worker. The dev toolbar has a Cache tab: the page's tags, its cached reads (kept or computed), what it read from the request, how production renders it and why, and the calls that bring it up to date.",
	symbols: [
		'AbsoluteRequestStore',
		'CachedOptions',
		'CacheLifeProfile',
		'DataCacheStore',
		'RedisDataCacheClient',
		'cacheLife',
		'cached',
		'redisDataCacheStore',
		'registerDataCacheStore',
		'revalidateTag'
	]
};
