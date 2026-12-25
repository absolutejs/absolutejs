import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	cachedGuard,
	invalidateGuards
} from '../../../../src/svelte/router/guardCache';
import { redirect } from '../../../../src/svelte/router/guards';
import type { NavigationContext } from '../../../../types/svelteRouter';

/* cachedGuard reuses a guard's decision in the browser and never on the
 * server, where a kept decision would be shared between visitors. */

/* Another file may leave `window` declared but undefined, so it is set
 * whenever it is not usable and put back exactly as it was. */
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

beforeAll(() => {
	if (typeof Reflect.get(globalThis, 'window') === 'undefined')
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: globalThis,
			writable: true
		});
});

afterAll(() => {
	if (windowDescriptor)
		Object.defineProperty(globalThis, 'window', windowDescriptor);
	else Reflect.deleteProperty(globalThis, 'window');
});

const navigation = (path: string, request?: Request): NavigationContext => ({
	from: null,
	params: {},
	request,
	to: new URL(path, 'http://localhost/'),
	type: 'link'
});

type Calls = { count: number };

const counting = (result: () => unknown) => {
	const calls: Calls = { count: 0 };
	const guard = async () => {
		calls.count += 1;

		return result() as undefined;
	};

	return { calls, guard };
};

describe('cachedGuard', () => {
	test('reuses a decision for the same address', async () => {
		const { calls, guard } = counting(() => '/login');
		const cached = cachedGuard(guard);

		expect(await cached(navigation('/admin'))).toBe('/login');
		expect(await cached(navigation('/admin'))).toBe('/login');
		expect(calls.count).toBe(1);
	});

	test('keys by path and query by default', async () => {
		const { calls, guard } = counting(() => undefined);
		const cached = cachedGuard(guard);
		await cached(navigation('/a'));
		await cached(navigation('/a?tab=2'));
		await cached(navigation('/b'));

		expect(calls.count).toBe(3);
	});

	test('a custom key can share one decision', async () => {
		const { calls, guard } = counting(() => undefined);
		const cached = cachedGuard(guard, { key: () => 'session' });
		await cached(navigation('/a'));
		await cached(navigation('/b'));

		expect(calls.count).toBe(1);
	});

	test('runs again once the ttl has passed', async () => {
		const { calls, guard } = counting(() => undefined);
		const cached = cachedGuard(guard, { ttl: 20 });
		await cached(navigation('/a'));
		await Bun.sleep(40);
		await cached(navigation('/a'));

		expect(calls.count).toBe(2);
	});

	test('invalidateGuards forgets every decision', async () => {
		const { calls, guard } = counting(() => false);
		const cached = cachedGuard(guard);
		await cached(navigation('/a'));
		invalidateGuards();
		await cached(navigation('/a'));

		expect(calls.count).toBe(2);
	});

	test('remembers a thrown redirect, not other errors', async () => {
		let throws: unknown = redirect('/login');
		const calls: Calls = { count: 0 };
		const cached = cachedGuard(() => {
			calls.count += 1;
			throw throws;
		});

		await expect(cached(navigation('/a'))).rejects.toMatchObject({
			redirect: '/login'
		});
		await expect(cached(navigation('/a'))).rejects.toMatchObject({
			redirect: '/login'
		});
		expect(calls.count).toBe(1);

		throws = new Error('network');
		await expect(cached(navigation('/b'))).rejects.toThrow('network');
		await expect(cached(navigation('/b'))).rejects.toThrow('network');
		expect(calls.count).toBe(3);
	});

	test('never caches during the server render', async () => {
		const { calls, guard } = counting(() => undefined);
		const cached = cachedGuard(guard);
		const request = new Request('http://localhost/a');
		await cached(navigation('/a', request));
		await cached(navigation('/a', request));

		expect(calls.count).toBe(2);
	});
});
