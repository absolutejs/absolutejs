import { createHash } from 'node:crypto';
import { fromWire, toWire, type WireValue } from '../next/actionValues';
import {
	type CacheScope,
	currentCacheScope,
	runInCacheScope
} from './cacheScope';
import { cacheTag } from './cacheTags';
import { getAbsoluteRequestStore, type DataCacheRead } from './requestContext';
import { onWorkerMessage, publishToWorkers } from './workerBus';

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
 * Kept in this process's memory. The workers of a clustered server each
 * keep their own and hear each other's revalidations (workerBus.ts);
 * machines that share no memory register a shared store
 * (`registerDataCacheStore`), which is then the only copy. */

export type CachedOptions = {
	/** Names the cached function. Defaults to a hash of its source, which
	 *  two functions with the same source but different captured values
	 *  would share: name them. Required to share a store between
	 *  deployments whose code differs. */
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

/** A store shared by every machine, in place of each one's memory. */
export type DataCacheStore = {
	get: (key: string) => Promise<string | null | undefined>;
	/** Drops every value carrying one of `tags`. */
	invalidateTags: (tags: string[]) => Promise<void>;
	set: (
		key: string,
		value: string,
		options: { seconds: number | undefined; tags: string[] }
	) => Promise<void>;
};

/** The part of a Redis client the Redis store uses: Bun's `RedisClient`
 *  has it, and so does anything shaped the same. */
export type RedisDataCacheClient = {
	send: (command: string, args: string[]) => Promise<unknown>;
};

type Entry = {
	expiresAt: number;
	tags: string[];
	value: unknown;
};

type InFlight = { generation: number; promise: Promise<unknown> };

type CacheState = {
	entries: Map<string, Entry>;
	/** Counts revalidations; a value computed across one is not kept. */
	generation: number;
	inFlight: Map<string, InFlight>;
	store: DataCacheStore | undefined;
	tagGenerations: Map<string, number>;
	tagIndex: Map<string, Set<string>>;
};

const STATE_KEY = Symbol.for('absolutejs.dataCache');
const MAX_ENTRIES = 5000;
const MS_PER_SECOND = 1000;
const NAME_HASH_LENGTH = 16;
const DEFAULT_REDIS_PREFIX = 'absolutejs:data:';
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

const forgetTags = (state: CacheState, tags: readonly string[]) => {
	state.generation += 1;
	tags.forEach((tag) => {
		state.tagGenerations.set(tag, state.generation);
		state.tagIndex.get(tag)?.forEach((key) => state.entries.delete(key));
		state.tagIndex.delete(tag);
	});
};

const isTagList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((tag) => typeof tag === 'string');

const cacheState = () => {
	const existing: unknown = Reflect.get(globalThis, STATE_KEY);
	if (isState(existing)) return existing;
	const created: CacheState = {
		entries: new Map(),
		generation: 0,
		inFlight: new Map(),
		store: undefined,
		tagGenerations: new Map(),
		tagIndex: new Map()
	};
	Reflect.set(globalThis, STATE_KEY, created);
	// Another worker's revalidation (workerBus.ts).
	onWorkerMessage('data-cache', (tags) => {
		if (isTagList(tags)) forgetTags(created, tags);
	});

	return created;
};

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

const hashOf = (text: string) =>
	createHash('sha256').update(text).digest('hex').slice(0, NAME_HASH_LENGTH);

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

const lifetimeOf = (
	life: number | false | undefined,
	fallback: number | false
) => {
	const seconds = life ?? fallback;

	return seconds === false ? undefined : seconds;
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

const isStoredValue = (
	value: unknown
): value is { tags: string[]; value: unknown } =>
	typeof value === 'object' &&
	value !== null &&
	'value' in value &&
	isTagList(Reflect.get(value, 'tags'));

const readStore = async (store: DataCacheStore, key: string) => {
	const text = await store.get(key);
	if (typeof text !== 'string') return undefined;
	const parsed: unknown = JSON.parse(text);

	return isStoredValue(parsed)
		? { tags: parsed.tags, value: fromWire(parsed.value) }
		: undefined;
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
	const revalidatedSince = tags.some(
		(tag) => (state.tagGenerations.get(tag) ?? 0) > started
	);
	if (!revalidatedSince && state.store)
		await state.store.set(
			key,
			JSON.stringify({ tags, value: toWire(value) }),
			{ seconds, tags }
		);
	else if (!revalidatedSince)
		keepInMemory(state, key, {
			expiresAt:
				seconds === undefined
					? Number.POSITIVE_INFINITY
					: Date.now() + seconds * MS_PER_SECOND,
			tags,
			value
		});

	return { tags, value };
};

const lookup = async (
	state: CacheState,
	key: string,
	run: () => unknown,
	options: CachedOptions
) => {
	const { store } = state;
	if (store) {
		const shared = await readStore(store, key);
		if (shared) return { ...shared, outcome: 'hit' as const };
	}
	const { entry, expired } = store
		? { entry: undefined, expired: false }
		: freshEntry(state, key);
	if (entry) return { ...entry, outcome: 'hit' as const };
	const computed = await compute(state, key, run, options);

	return {
		...computed,
		outcome: expired ? ('expired' as const) : ('miss' as const)
	};
};

const outcomeOf = (result: object) => {
	const outcome: unknown = Reflect.get(result, 'outcome');

	return outcome === 'expired' || outcome === 'miss' ? outcome : 'hit';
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
		if (!isStoredValue(result)) throw new Error('cached(): lost its value');
		// The page reading the value shows the data it came from.
		if (result.tags.length > 0) cacheTag(...result.tags);
		noteRead({
			key: name,
			ms: Math.round(performance.now() - started),
			outcome: pending ? 'shared' : outcomeOf(result),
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
/** @internal Forgets every cached value in this process (tests). */
export const clearDataCache = () => {
	const state = cacheState();
	state.entries.clear();
	state.inFlight.clear();
	state.tagIndex.clear();
};
/** @internal Drops the cached values carrying any of `tags`, here, in the
 *  other workers and in the shared store. Called by `revalidateTag`. */
export const invalidateCachedTags = async (tags: readonly string[]) => {
	if (tags.length === 0) return;
	const state = cacheState();
	forgetTags(state, tags);
	publishToWorkers('data-cache', [...tags]);
	await state.store?.invalidateTags([...tags]);
};
/** A data cache store in Redis: one key per value, with its lifetime, and
 *  a set per tag naming the values that carry it. */
export const redisDataCacheStore = (
	client: RedisDataCacheClient,
	{ prefix = DEFAULT_REDIS_PREFIX }: { prefix?: string } = {}
) => {
	const valueKey = (key: string) => `${prefix}v:${key}`;
	const tagKey = (tag: string) => `${prefix}t:${tag}`;
	const store: DataCacheStore = {
		get: async (key) => {
			const value: unknown = await client.send('GET', [valueKey(key)]);

			return typeof value === 'string' ? value : undefined;
		},
		invalidateTags: async (tags) => {
			const members = await Promise.all(
				tags.map(async (tag) => {
					const keys: unknown = await client.send('SMEMBERS', [
						tagKey(tag)
					]);

					return Array.isArray(keys)
						? keys.filter((key) => typeof key === 'string')
						: [];
				})
			);
			const doomed = [...new Set(members.flat()), ...tags.map(tagKey)];
			if (doomed.length > 0) await client.send('DEL', doomed);
		},
		set: async (key, value, { seconds, tags }) => {
			await client.send(
				'SET',
				seconds === undefined
					? [valueKey(key), value]
					: [valueKey(key), value, 'EX', String(Math.max(1, seconds))]
			);
			await Promise.all(
				tags.map((tag) =>
					client.send('SADD', [tagKey(tag), valueKey(key)])
				)
			);
		}
	};

	return store;
};
/** Keeps cached values in a store every machine reaches, rather than in
 *  each one's memory, so a revalidation on one machine is seen by all.
 *
 *      registerDataCacheStore(redisDataCacheStore(new Bun.RedisClient()));
 *
 *  Values must then be what a server action can return (JSON, dates,
 *  maps, sets, big integers, typed arrays). Pass `undefined` to go back
 *  to memory. */
export const registerDataCacheStore = (store: DataCacheStore | undefined) => {
	cacheState().store = store;
};
