import { createHash, randomUUID } from 'node:crypto';
import { fromWire, toWire, type WireValue } from '../next/actionValues';
import {
	type CacheScope,
	currentCacheScope,
	runInCacheScope
} from './cacheScope';
import { cacheTag } from './cacheTags';
import { getAbsoluteRequestStore, type DataCacheRead } from './requestContext';
import {
	instanceBusConnected,
	onWorkerMessage,
	publishToWorkers
} from './workerBus';
import { watchAbsoluteCalls } from '../health/log';

/* The data cache: a function's result kept across requests, keyed on its
 * arguments, until a tag it carries is revalidated or its time is up.
 *
 *     const getPosts = cached(async (author: string) => db.posts.by(author), {
 *         tags: ['posts']
 *     });
 *
 * One model with pre-rendered pages and live pages: a cached value's
 * tags are declared on the page that reads it, as if the page had called
 * `cacheTag()` itself, so `revalidateTag('posts')` drops the value,
 * re-renders the pre-rendered pages that showed it and refreshes the
 * open ones. Nothing else clears it but time (`revalidate`).
 *
 * Kept in each instance's memory. Revalidations reach the other
 * instances (workerBus.ts): the workers of a clustered server without
 * setup, other machines over the channel bus given to
 * `connectInstanceBus`. A blob store (`registerDataCacheStore`: S3, R2, a
 * shared disk, through `@absolutejs/blob`) lets instances share the
 * values themselves, so one computes and the rest read.
 *
 * In the store, a revalidation gives each of its tags a new random id,
 * and a stored value names the ids its tags had when it was written; it
 * is used only while they still match. No clocks are compared, so
 * machines whose clocks disagree cannot serve each other stale values. */

export type CachedOptions = {
	/** Names the cached function. Defaults to a hash of its source, which
	 *  two functions with the same source but different captured values
	 *  would share: name them. Name them too when deployments whose code
	 *  differs share a store. */
	key?: string;
	/** Seconds the value is kept; `false` (the default) keeps it until a
	 *  tag is revalidated. `cacheLife()` inside the function overrides
	 *  it. */
	revalidate?: number | false;
	/** Tags the value carries, besides those `cacheTag()` declares inside
	 *  the function. */
	tags?: string[];
};

/** `cacheLife()`'s named lifetimes, as Next.js names them. */
export type CacheLifeProfile =
	'days' | 'default' | 'hours' | 'max' | 'minutes' | 'seconds' | 'weeks';

/** The part of a blob store the data cache uses: `@absolutejs/blob`'s
 *  `BlobStore` (`s3BlobStore`, `localBlobStore`, …) has it, and so does
 *  anything shaped the same. */
export type DataCacheBlobStore = {
	get: (key: string) => Promise<Uint8Array | null>;
	put: (
		key: string,
		body: string,
		options?: { contentType?: string }
	) => Promise<unknown>;
};

export type DataCacheStoreOptions = {
	/** Put in front of every key, so the store can share a bucket with
	 *  other things. Default `absolutejs-data/`. */
	prefix?: string;
};

type Entry = {
	expiresAt: number;
	tags: string[];
	value: unknown;
};

type Looked = {
	outcome: DataCacheRead['outcome'];
	tags: string[];
	value: unknown;
};

type InFlight = { generation: number; promise: Promise<Looked> };

type Store = { blob: DataCacheBlobStore; prefix: string };

type CacheState = {
	entries: Map<string, Entry>;
	/** Counts revalidations; a value computed across one is not kept. */
	generation: number;
	inFlight: Map<string, InFlight>;
	store: Store | undefined;
	tagGenerations: Map<string, number>;
	/** Each tag's id in the store, as this instance last heard it. */
	tagIds: Map<string, string>;
	tagIndex: Map<string, Set<string>>;
};

const STATE_KEY = Symbol.for('absolutejs.dataCache');
const MAX_ENTRIES = 5000;
const MS_PER_SECOND = 1000;
const NAME_HASH_LENGTH = 16;
const FULL_HASH_LENGTH = 64;
const DEFAULT_PREFIX = 'absolutejs-data/';
/** A tag never revalidated has no object in the store. */
const NEVER_REVALIDATED = '-';
const LIFETIMES: Record<CacheLifeProfile, number> = {
	days: 86_400,
	default: 900,
	hours: 3600,
	max: 2_592_000,
	minutes: 60,
	seconds: 1,
	weeks: 604_800
};

const isState = (value: unknown): value is CacheState =>
	typeof value === 'object' &&
	value !== null &&
	Reflect.get(value, 'entries') instanceof Map;

const isStringRecord = (value: unknown): value is Record<string, string> =>
	typeof value === 'object' &&
	value !== null &&
	Object.values(value).every((entry) => typeof entry === 'string');

const isTagList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((tag) => typeof tag === 'string');

const forgetTags = (
	state: CacheState,
	tags: readonly string[],
	ids: Record<string, string> = {}
) => {
	state.generation += 1;
	tags.forEach((tag) => {
		state.tagGenerations.set(tag, state.generation);
		const id = ids[tag];
		if (id === undefined) state.tagIds.delete(tag);
		else state.tagIds.set(tag, id);
		state.tagIndex.get(tag)?.forEach((key) => state.entries.delete(key));
		state.tagIndex.delete(tag);
	});
};

const cacheState = () => {
	const existing: unknown = Reflect.get(globalThis, STATE_KEY);
	if (isState(existing)) return existing;
	const created: CacheState = {
		entries: new Map(),
		generation: 0,
		inFlight: new Map(),
		store: undefined,
		tagGenerations: new Map(),
		tagIds: new Map(),
		tagIndex: new Map()
	};
	Reflect.set(globalThis, STATE_KEY, created);
	// Another instance's revalidation (workerBus.ts).
	onWorkerMessage('data-cache', (payload) => {
		if (typeof payload !== 'object' || payload === null) return;
		const tags: unknown = Reflect.get(payload, 'tags');
		const ids: unknown = Reflect.get(payload, 'ids');
		if (isTagList(tags))
			forgetTags(created, tags, isStringRecord(ids) ? ids : {});
	});

	return created;
};

/* Memory is right only while this instance hears every revalidation:
 * always, unless a store is shared with machines it has no bus to. */
const memoryTrusted = (state: CacheState) =>
	state.store === undefined || instanceBusConnected();

/* Arguments as a key: JSON with object keys in order, so `{ a, b }` and
 * `{ b, a }` are one key, and with dates, maps and the rest tagged as a
 * server action's arguments are (next/actionValues.ts). */
const sortedWire = (value: WireValue): WireValue => {
	if (Array.isArray(value)) return value.map(sortedWire);
	if (value === null || typeof value !== 'object') return value;

	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sortedWire(value[key] ?? null)])
	);
};

const argumentsKey = (args: unknown[]) => {
	try {
		return JSON.stringify(sortedWire(toWire(args)));
	} catch {
		throw new TypeError(
			'cached(): a cached function is keyed on its arguments, so they must be values (strings, numbers, plain objects, arrays, dates, maps, sets), not functions or files.'
		);
	}
};

const hashOf = (text: string, length = NAME_HASH_LENGTH) =>
	createHash('sha256').update(text).digest('hex').slice(0, length);

const valueKey = (store: Store, key: string) =>
	`${store.prefix}v/${hashOf(key, FULL_HASH_LENGTH)}.json`;
const tagKey = (store: Store, tag: string) =>
	`${store.prefix}t/${hashOf(tag, FULL_HASH_LENGTH)}`;

const noteRead = (read: DataCacheRead) => {
	const store = getAbsoluteRequestStore();
	if (!store) return;
	store.dataCacheReads = [...(store.dataCacheReads ?? []), read];
};

const keepInMemory = (state: CacheState, key: string, entry: Entry) => {
	state.entries.delete(key);
	state.entries.set(key, entry);
	entry.tags.forEach((tag) => {
		const keys = state.tagIndex.get(tag) ?? new Set<string>();
		keys.add(key);
		state.tagIndex.set(tag, keys);
	});
	// The oldest first: a Map iterates in insertion order, and a value
	// read is moved to the end.
	while (state.entries.size > MAX_ENTRIES) {
		const [oldest] = state.entries.keys();
		if (oldest === undefined) break;
		state.entries.delete(oldest);
	}
};

const freshEntry = (state: CacheState, key: string) => {
	const entry = state.entries.get(key);
	if (!entry) return { entry: undefined, expired: false };
	if (entry.expiresAt > Date.now()) {
		// Most recently used.
		state.entries.delete(key);
		state.entries.set(key, entry);

		return { entry, expired: false };
	}
	state.entries.delete(key);

	return { entry: undefined, expired: true };
};

const decoder = new TextDecoder();

const readText = async (blob: DataCacheBlobStore, key: string) => {
	const bytes = await blob.get(key);

	return bytes === null ? undefined : decoder.decode(bytes);
};

/* A tag's current id in the store. Remembered when this instance hears
 * every revalidation; asked for each time when it might not. */
const currentTagId = async (state: CacheState, store: Store, tag: string) => {
	const trusted = memoryTrusted(state);
	const known = trusted ? state.tagIds.get(tag) : undefined;
	if (known !== undefined) return known;
	const id =
		(await readText(store.blob, tagKey(store, tag))) ?? NEVER_REVALIDATED;
	if (trusted) state.tagIds.set(tag, id);

	return id;
};

const tagIdsFor = async (state: CacheState, store: Store, tags: string[]) => {
	const pairs = await Promise.all(
		tags.map(async (tag) => [tag, await currentTagId(state, store, tag)])
	);
	const ids: Record<string, string> = Object.fromEntries(pairs);

	return ids;
};

type StoredValue = {
	expiresAt: number | null;
	tagIds: Record<string, string>;
	value: unknown;
};

const isStoredValue = (value: unknown): value is StoredValue =>
	typeof value === 'object' &&
	value !== null &&
	'value' in value &&
	isStringRecord(Reflect.get(value, 'tagIds'));

/* A value another instance (or this one, before a restart) stored, if it
 * is still good: not past its time, and none of its tags revalidated
 * since it was written. */
const readStored = async (state: CacheState, store: Store, key: string) => {
	const text = await readText(store.blob, valueKey(store, key));
	if (text === undefined) return undefined;
	const parsed: unknown = JSON.parse(text);
	if (!isStoredValue(parsed)) return undefined;
	if (parsed.expiresAt !== null && parsed.expiresAt <= Date.now())
		return undefined;
	const tags = Object.keys(parsed.tagIds);
	const current = await tagIdsFor(state, store, tags);
	if (tags.some((tag) => current[tag] !== parsed.tagIds[tag]))
		return undefined;
	const entry: Entry = {
		expiresAt: parsed.expiresAt ?? Number.POSITIVE_INFINITY,
		tags,
		value: fromWire(parsed.value)
	};

	return entry;
};

const lifetimeOf = (
	life: number | false | undefined,
	fallback: number | false
) => {
	const seconds = life ?? fallback;

	return seconds === false ? undefined : seconds;
};

/* One computation of a missing value. Kept only if no tag it carries was
 * revalidated while it ran: it may have read the data from before. */
const compute = async (
	state: CacheState,
	key: string,
	run: () => unknown,
	options: CachedOptions
) => {
	const started = state.generation;
	const scope: CacheScope = { tags: new Set(options.tags ?? []) };
	const value: unknown = await runInCacheScope(scope, run);
	const tags = [...scope.tags];
	const seconds = lifetimeOf(scope.life, options.revalidate ?? false);
	const expiresAt =
		seconds === undefined
			? Number.POSITIVE_INFINITY
			: Date.now() + seconds * MS_PER_SECOND;
	const revalidatedSince = tags.some(
		(tag) => (state.tagGenerations.get(tag) ?? 0) > started
	);
	if (revalidatedSince) return { tags, value };
	const { store } = state;
	if (store)
		await store.blob.put(
			valueKey(store, key),
			JSON.stringify({
				expiresAt: seconds === undefined ? null : expiresAt,
				tagIds: await tagIdsFor(state, store, tags),
				value: toWire(value)
			}),
			{ contentType: 'application/json' }
		);
	if (memoryTrusted(state))
		keepInMemory(state, key, { expiresAt, tags, value });

	return { tags, value };
};

const lookup = async (
	state: CacheState,
	key: string,
	run: () => unknown,
	options: CachedOptions
) => {
	const { entry, expired } = memoryTrusted(state)
		? freshEntry(state, key)
		: { entry: undefined, expired: false };
	if (entry) {
		const looked: Looked = { ...entry, outcome: 'hit' };

		return looked;
	}
	const { store } = state;
	const stored = store ? await readStored(state, store, key) : undefined;
	if (stored) {
		if (memoryTrusted(state)) keepInMemory(state, key, stored);
		const looked: Looked = { ...stored, outcome: 'stored' };

		return looked;
	}
	const computed = await compute(state, key, run, options);
	const looked: Looked = {
		...computed,
		outcome: expired ? 'expired' : 'miss'
	};

	return looked;
};

/** Keeps `load`'s result across requests, keyed on its arguments.
 *
 *      const getPosts = cached(async (author: string) => {
 *          cacheTag('posts', `author:${author}`);
 *          return db.posts.by(author);
 *      });
 *
 *  The value is dropped when a tag it carries is revalidated
 *  (`revalidateTag`), and after `revalidate` seconds if given. Calls with
 *  the same arguments while one is being computed share it. A page that
 *  reads a cached value carries its tags, so revalidating them refreshes
 *  the page too. A function that throws is not cached. */
export const cached =
	<Args extends unknown[], Result>(
		load: (...args: Args) => Result | Promise<Result>,
		options: CachedOptions = {}
	) =>
	async (...args: Args) => {
		const state = cacheState();
		const name = options.key ?? `fn:${hashOf(load.toString())}`;
		const key = `${name}:${argumentsKey(args)}`;
		const started = performance.now();
		const joined = state.inFlight.get(key);
		const pending =
			joined && joined.generation === state.generation
				? joined.promise
				: undefined;
		const promise =
			pending ?? lookup(state, key, () => load(...args), options);
		if (!pending) {
			state.inFlight.set(key, { generation: state.generation, promise });
			void promise
				.catch(() => undefined)
				.finally(() => {
					if (state.inFlight.get(key)?.promise === promise)
						state.inFlight.delete(key);
				});
		}
		const result = await promise;
		// The page reading the value shows the data it came from.
		if (result.tags.length > 0) cacheTag(...result.tags);
		noteRead({
			key: name,
			ms: Math.round(performance.now() - started),
			outcome: pending ? 'shared' : result.outcome,
			tags: result.tags
		});

		// What `load` resolved to, kept as it was (see eslint.config.mjs).
		return result.value as Awaited<Result>;
	};

/** How long the value being computed inside `cached()` may be kept: a
 *  number of seconds, `false` for until revalidated, or one of Next.js's
 *  named lifetimes ('minutes', 'hours', 'days', …). Outside a cached
 *  function it does nothing. */
export const cacheLife = (
	life: CacheLifeProfile | false | number | { revalidate?: number }
) => {
	const scope = currentCacheScope();
	if (!scope) return;
	if (typeof life === 'string') scope.life = LIFETIMES[life];
	else if (typeof life === 'object') scope.life = life.revalidate ?? false;
	else scope.life = life;
};

/** @internal Forgets every cached value this process holds in memory
 *  (tests). */
export const clearDataCache = () => {
	const state = cacheState();
	state.entries.clear();
	state.inFlight.clear();
	state.tagIndex.clear();
	state.tagIds.clear();
};

/** @internal Drops the cached values carrying any of `tags`, here, in the
 *  store and in the other instances. Called by `revalidateTag`. */
export const invalidateCachedTags = async (tags: readonly string[]) => {
	if (tags.length === 0) return;
	const state = cacheState();
	const { store } = state;
	// New ids in the store retire every stored value naming the old ones.
	const ids: Record<string, string> = store
		? Object.fromEntries(tags.map((tag) => [tag, randomUUID()]))
		: {};
	forgetTags(state, tags, ids);
	if (store)
		await Promise.all(
			tags.map((tag) =>
				store.blob.put(tagKey(store, tag), ids[tag] ?? randomUUID(), {
					contentType: 'text/plain'
				})
			)
		);
	publishToWorkers('data-cache', { ids, tags: [...tags] });
};

/** Shares cached values through a blob store every instance reaches, so
 *  one computes a value and the others read it, and values outlive a
 *  restart:
 *
 *      import { s3BlobStore } from '@absolutejs/blob/s3';
 *
 *      registerDataCacheStore(s3BlobStore({ bucket: 'my-app-cache' }));
 *
 *  Values must then be what a server action can return (JSON, dates,
 *  maps, sets, big integers, typed arrays). Machines should also share a
 *  bus (`connectInstanceBus`): without one, each read asks the store
 *  whether its tags were revalidated, since another machine may have.
 *  Pass `undefined` to keep values in memory only. */
export const registerDataCacheStore = (
	blob: DataCacheBlobStore | undefined,
	{ prefix = DEFAULT_PREFIX }: DataCacheStoreOptions = {}
) => {
	const state = cacheState();
	// Every store call is recorded (absolute_data_cache).
	state.store = blob
		? { blob: watchAbsoluteCalls('data_cache', blob), prefix }
		: undefined;
	state.tagIds.clear();
};
