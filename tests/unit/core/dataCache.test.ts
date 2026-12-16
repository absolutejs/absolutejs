import { afterEach, describe, expect, test } from 'bun:test';
import { cacheTag } from '../../../src/core/cacheTags';
import {
	cached,
	cacheLife,
	clearDataCache,
	type RedisDataCacheClient,
	redisDataCacheStore,
	registerDataCacheStore
} from '../../../src/core/dataCache';
import {
	getAbsoluteRequestStore,
	runWithAbsoluteRequest
} from '../../../src/core/requestContext';
import { revalidateTag } from '../../../src/core/revalidate';

afterEach(() => {
	registerDataCacheStore(undefined);
	clearDataCache();
});

const counter = () => {
	const calls: unknown[][] = [];

	return {
		calls,
		load: async (...args: unknown[]) => {
			calls.push(args);

			return { args, call: calls.length };
		}
	};
};

describe('cached()', () => {
	test('keeps a result per arguments, objects keyed by content not key order', async () => {
		const { calls, load } = counter();
		const read = cached(load, { key: 'per-args' });
		await read('a', { x: 1, y: 2 });
		await read('a', { x: 1, y: 2 });
		await read('a', { x: 1, y: 2 });
		// The same object, its keys the other way round.
		await read(
			'a',
			Object.fromEntries([
				['y', 2],
				['x', 1]
			])
		);
		await read('b');
		expect(calls.length).toBe(2);
	});

	test('calls made while one is computing share it', async () => {
		const { calls, load } = counter();
		const read = cached(load, { key: 'shared' });
		await Promise.all([read(1), read(1), read(1)]);
		expect(calls.length).toBe(1);
	});

	test('revalidateTag drops values carrying the tag, declared either way', async () => {
		const { calls, load } = counter();
		const byOption = cached(load, { key: 'tag-option', tags: ['posts'] });
		const byCall = cached(
			async (id: number) => {
				cacheTag(`post:${id}`);

				return load(id);
			},
			{ key: 'tag-call' }
		);
		await byOption();
		await byCall(7);
		await revalidateTag('posts');
		await byOption();
		await byCall(7);
		expect(calls.length).toBe(3);
		await revalidateTag('post:7');
		await byCall(7);
		expect(calls.length).toBe(4);
	});

	test('a value computed across a revalidation of its tag is not kept', async () => {
		let release = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = () => {
				resolve();

				return undefined;
			};
		});
		let calls = 0;
		const read = cached(
			async () => {
				calls += 1;
				await gate;

				return calls;
			},
			{ key: 'race', tags: ['race'] }
		);
		const first = read();
		await revalidateTag('race');
		release();
		await first;
		await read();
		expect(calls).toBe(2);
	});

	test('cacheLife and revalidate expire a value', async () => {
		const { calls, load } = counter();
		const read = cached(
			async () => {
				cacheLife(0);

				return load();
			},
			{ key: 'life' }
		);
		await read();
		await read();
		expect(calls.length).toBe(2);
	});

	test('a function that throws is not cached', async () => {
		let calls = 0;
		const read = cached(
			async () => {
				calls += 1;
				if (calls === 1) throw new Error('first fails');

				return calls;
			},
			{ key: 'throws' }
		);
		expect(read()).rejects.toThrow('first fails');
		await Bun.sleep(0);
		expect(await read()).toBe(2);
	});

	test('a page reading a cached value carries its tags, and the read is noted', async () => {
		const read = cached(async () => 'v', { key: 'page', tags: ['t1'] });
		const store = await runWithAbsoluteRequest(
			new Request('http://localhost/'),
			async () => {
				await read();
				await read();

				return getAbsoluteRequestStore();
			}
		);
		expect([...(store?.cacheTags ?? [])]).toEqual(['t1']);
		expect(store?.dataCacheReads?.map((entry) => entry.outcome)).toEqual([
			'miss',
			'hit'
		]);
	});

	test('arguments that are not values are refused', () => {
		const read = cached(async (_callback: () => void) => 1, {
			key: 'refuse'
		});
		expect(read(() => undefined)).rejects.toThrow(/keyed on its arguments/);
	});

	test('a shared store holds the values, dates intact, and drops them by tag', async () => {
		const data = new Map<string, string>();
		const sets = new Map<string, Set<string>>();
		const client: RedisDataCacheClient = {
			send: async (command: string, args: string[]) => {
				const [key = '', ...rest] = args;
				if (command === 'GET') return data.get(key) ?? null;
				if (command === 'SET') data.set(key, rest[0] ?? '');
				if (command === 'SADD')
					sets.set(key, new Set([...(sets.get(key) ?? []), ...rest]));
				if (command === 'SMEMBERS') return [...(sets.get(key) ?? [])];
				if (command === 'DEL')
					args.forEach((name) => {
						data.delete(name);
						sets.delete(name);
					});

				return 'OK';
			}
		};
		registerDataCacheStore(redisDataCacheStore(client));
		let calls = 0;
		const read = cached(
			async () => {
				calls += 1;

				return { at: new Date(0), calls };
			},
			{ key: 'store', tags: ['stored'] }
		);
		const first = await read();
		clearDataCache();
		const second = await read();
		expect(second.at).toBeInstanceOf(Date);
		expect(second.calls).toBe(first.calls);
		await revalidateTag('stored');
		expect((await read()).calls).toBe(2);
	});
});
