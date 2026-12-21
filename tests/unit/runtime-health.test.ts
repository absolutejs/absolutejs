import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cached, registerDataCacheStore } from '../../src/core/dataCache';
import { liveHubOver } from '../../src/core/livePages';
import { currentPageStore, registerPageStore } from '../../src/core/pageStore';
import { connectInstanceBus, publishToWorkers } from '../../src/core/workerBus';
import {
	type AbsoluteHealthCheckName,
	clearAbsoluteHealthLog,
	createAbsoluteHealthChecks
} from '../../src/health';

const ATTEMPTS = 3;

const run = async (name: AbsoluteHealthCheckName) => {
	const check = createAbsoluteHealthChecks({ graceMs: 0 }).find(
		(entry) => entry.name === name
	);
	if (!check) throw new Error(`no check ${name}`);

	return check.check();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const refused = async () => {
	throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
};

beforeEach(() => clearAbsoluteHealthLog());
afterEach(() => {
	clearAbsoluteHealthLog();
	registerPageStore(undefined);
	registerDataCacheStore(undefined);
	connectInstanceBus(undefined);
});

describe('runtime health', () => {
	test('names its checks', () => {
		expect(createAbsoluteHealthChecks().map((check) => check.name)).toEqual(
			[
				'absolute_page_store',
				'absolute_data_cache',
				'absolute_instance_bus',
				'absolute_images',
				'absolute_action_captures'
			]
		);
	});

	test('a page store that keeps failing fails, keyed by method', async () => {
		registerPageStore({
			delete: refused,
			get: refused,
			list: refused,
			put: refused
		});
		const store = currentPageStore()?.store;
		if (!store) throw new Error('no store');
		await Promise.all(
			Array.from({ length: ATTEMPTS }, () =>
				store.list('').catch(() => undefined)
			)
		);
		expect(await run('absolute_page_store')).toMatchObject({
			observed: { failing: ['list'] },
			status: 'fail'
		});
	});

	test('a data cache store that keeps failing fails', async () => {
		registerDataCacheStore({ get: refused, put: refused });
		const load = cached(async (id: number) => id, { key: 'health-test' });
		await Promise.all(
			Array.from({ length: ATTEMPTS }, (_, index) =>
				load(index).catch(() => undefined)
			)
		);
		expect(await run('absolute_data_cache')).toMatchObject({
			status: 'fail'
		});
	});

	test('a bus that cannot subscribe fails at once', async () => {
		connectInstanceBus({ subscribe: refused, publish: () => undefined });
		await settle();
		expect(await run('absolute_instance_bus')).toMatchObject({
			message: expect.stringContaining('stopped hearing the others'),
			status: 'fail'
		});
	});

	test('a bus that delivers passes; failing publishes fail', async () => {
		let failing = false;
		connectInstanceBus({
			publish: () => (failing ? refused() : undefined),
			subscribe: () => undefined
		});
		publishToWorkers('data-cache', {});
		await settle();
		expect((await run('absolute_instance_bus')).status).toBe('pass');
		failing = true;
		Array.from({ length: ATTEMPTS }, () => publishToWorkers('live', 'x'));
		await settle();
		expect((await run('absolute_instance_bus')).status).toBe('fail');
	});

	test('a live hub whose bus cannot subscribe fails at once', async () => {
		liveHubOver({ subscribe: refused, publish: () => undefined });
		await settle();
		expect(await run('absolute_instance_bus')).toMatchObject({
			observed: { failing: ['live.subscribe'] },
			status: 'fail'
		});
	});
});
