import { afterEach, describe, expect, test } from 'bun:test';
import { cacheTag } from '../../../src/core/cacheTags';
import {
	cached,
	cacheLife,
	clearDataCache,
	type DataCacheBlobStore,
	registerDataCacheStore
} from '../../../src/core/dataCache';
import {
	connectInstanceBus,
	type InstanceBus,
	type WorkerBusMessage
} from '../../../src/core/workerBus';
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
		await expect(read()).rejects.toThrow('first fails');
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

	test('arguments that are not values are refused', async () => {
		const read = cached(async (_callback: () => void) => 1, {
			key: 'refuse'
		});
		await expect(read(() => undefined)).rejects.toThrow(
			/keyed on its arguments/
		);
	});

	test('a blob store shares values between instances, dates intact', async () => {
		const blobs = new Map<string, string>();
		const blob: DataCacheBlobStore = {
			get: async (key) => {
				const text = blobs.get(key);

				return text === undefined
					? null
					: new TextEncoder().encode(text);
			},
			put: async (key, body) => {
				blobs.set(key, body);
			}
		};
		registerDataCacheStore(blob);
		let calls = 0;
		const read = cached(
			async () => {
				calls += 1;

				return { at: new Date(0), calls };
			},
			{ key: 'store', tags: ['stored'] }
		);
		const first = await read();
		// Another instance: nothing in memory, the store has it.
		clearDataCache();
		const second = await read();
		expect(second.at).toBeInstanceOf(Date);
		expect(second.calls).toBe(first.calls);
		expect(calls).toBe(1);

		// Another machine revalidated the tag, with no bus to say so: the
		// tag's id in the store changed, and the stored value is not used.
		const tagObject = [...blobs.keys()].find((key) => key.includes('/t/'));
		const tagKeys = [...blobs.keys()].filter((key) => key.includes('/t/'));
		expect(tagObject).toBeUndefined();
		await revalidateTag('stored');
		const written = [...blobs.keys()].filter((key) => key.includes('/t/'));
		expect(written.length).toBe(tagKeys.length + 1);
		const [tagKey = ''] = written;
		clearDataCache();
		expect((await read()).calls).toBe(2);
		blobs.set(tagKey, 'changed-elsewhere');
		expect((await read()).calls).toBe(3);
	});

	test('revalidations reach the other instances over the bus, and theirs reach this one', async () => {
		const sent: WorkerBusMessage[] = [];
		let deliver: (message: unknown) => void = () => undefined;
		const bus: InstanceBus = {
			publish: (message) => {
				sent.push(message);
			},
			subscribe: (onMessage) => {
				deliver = onMessage;

				return () => undefined;
			}
		};
		connectInstanceBus(bus);
		try {
			const { calls, load } = counter();
			const read = cached(load, { key: 'bus', tags: ['bus-tag'] });
			await read();
			await revalidateTag('bus-tag');
			expect(
				sent.some(
					(message) =>
						message.channel === 'data-cache' &&
						JSON.stringify(message.payload).includes('bus-tag')
				)
			).toBe(true);
			await read();
			expect(calls.length).toBe(2);
			// Another machine's revalidation, heard over the bus.
			deliver({
				channel: 'data-cache',
				mark: 'absolutejs:worker-bus',
				origin: 'another-machine',
				payload: { ids: {}, tags: ['bus-tag'] }
			});
			await read();
			expect(calls.length).toBe(3);
			// This instance's own message coming back is ignored.
			const [own] = sent;
			deliver(own);
			await read();
			expect(calls.length).toBe(3);
		} finally {
			connectInstanceBus(undefined);
		}
	});
});
