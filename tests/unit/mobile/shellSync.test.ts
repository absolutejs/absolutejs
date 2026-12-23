import { expect, test } from 'bun:test';
import {
	createMemorySyncLocalStore,
	syncSessionKey
} from '@absolutejs/sync/client';
import { getSyncClientRuntimeTransport } from '@absolutejs/sync/client/runtime';
import { installAbsoluteMobileShellSync } from '../../../src/mobile/shellSync';
import { openMobileSession } from '../../../src/mobile/mobileSyncSession';
import { createMobileSyncPolicy } from '../../../src/mobile/syncServer';

function fixture() {
	const identity = {
		actor: 'a',
		account: 'account',
		tenant: 'tenant',
		sessionId: 'sid',
		permissionRevision: '1'
	};
	const grant = {
		identity,
		namespace: 'unique',
		readUntil: Date.now() + 60000,
		retry: 'review' as const
	};
	const state = { allowed: true, offline: false };
	const policy = createMobileSyncPolicy({
		authenticate: async () => grant,
		authorize: async () => state.allowed
	});
	const cache = new Map<string, string>();
	const storage = {
		get: async (key: string) => cache.get(key) ?? null,
		set: async (key: string, value: string) => {
			cache.set(key, value);
		},
		remove: async (key: string) => {
			cache.delete(key);
		}
	};
	const fixtureStore = createMemorySyncLocalStore({
		protection: {
			prepare: async () => ({
				id: 'test',
				seal: (v) => v,
				open: (v) => v
			})
		}
	});
	// Model native transaction metadata in this offline fixture. Plain memory is rejected below.
	const store: typeof fixtureStore = {
		...fixtureStore,
		transaction: (name, mode, run) =>
			fixtureStore.transaction(name, mode, (tx) =>
				run({ ...tx, protectedPersistence: true })
			)
	};
	const request = async (url: string, init: RequestInit) => {
		if (state.offline) throw Error('offline');
		return policy.session(new Request(url, init));
	};
	const input = {
		principal: 'a',
		origin: 'https://app.example',
		store,
		storage,
		request,
		signal: new AbortController().signal
	};
	return { grant, policy, state, cache, input };
}
test('allows a bounded protected restart with no online authority for mutations or reconnect', async () => {
	const { input, state, cache } = fixture();
	const first = await openMobileSession(input);
	await first.check('connect');
	first.close();
	const prior = [...cache.values()];
	state.offline = true;
	await expect(
		openMobileSession({ ...input, principal: 'b' })
	).rejects.toThrow();
	const resumed = await openMobileSession(input);
	await resumed.check('read');
	for (const action of ['connect', 'enqueue', 'dispatch', 'commit'] as const)
		await expect(resumed.check(action)).rejects.toThrow();
	expect([...cache.values()]).toEqual(prior);
	state.offline = false;
	state.allowed = false;
	await expect(resumed.check('connect')).rejects.toThrow();
	expect(resumed.valid()).toBe(false);
	expect(cache.size).toBe(0);
});
test('rechecks scope and refuses a replaced permission revision', async () => {
	const { input, policy, grant } = fixture();
	const active = await openMobileSession(input);
	const request = new Request(input.origin);
	expect(await policy.scope(request, active.identity, {})).toBe(
		syncSessionKey(grant.identity)
	);
	grant.identity.permissionRevision = '2';
	await expect(policy.scope(request, active.identity, {})).rejects.toThrow();
	await expect(active.check('dispatch')).rejects.toThrow();
	expect(active.valid()).toBe(false);
});
test('logout fences protected data and rejects the old namespace', async () => {
	const { input } = fixture();
	const active = await openMobileSession(input);
	await active.logout();
	await expect(openMobileSession(input)).rejects.toThrow();
	await expect(
		openMobileSession({ ...input, store: createMemorySyncLocalStore() })
	).rejects.toThrow();
});
test('installs the server namespace and clears it on sign-out', async () => {
	const { input, cache } = fixture();
	let notify: () => void = () => {};
	let reloaded = false;
	const dispose = await installAbsoluteMobileShellSync(
		{
			clientId: 'app',
			issuer: input.origin,
			redirectUri: 'app://auth',
			fetch: (url, init) => input.request(String(url), init ?? {}),
			principal: { namespace: 'a' },
			onPrincipalChange: (listener) => {
				notify = () => listener(null);
				return () => {};
			},
			socketTicket: async () => 'ticket'
		},
		{
			socketTickets: true,
			background: { endpoint: input.origin, intervalMinutes: 15 },
			storageSchema: { components: [] }
		},
		{
			storage: input.storage,
			createStore: () => input.store,
			clearBackground: async () => {},
			reportSchemaState: () => {},
			reload: () => {
				reloaded = true;
			}
		}
	);
	const durable = getSyncClientRuntimeTransport()?.durable;
	expect(durable?.namespace).toBe('unique');
	notify();
	expect(durable?.session?.valid()).toBe(false);
	await Bun.sleep(5);
	expect(cache.size).toBe(0);
	expect(reloaded).toBe(true);
	dispose();
});
test('reports only typed schema failure evidence from native migration errors', async () => {
	const schemaStates: unknown[] = [];
	const store = createMemorySyncLocalStore();
	store.getSchemaStatus = async () =>
		Promise.reject({
			code: 'INVALID_PLAN',
			message: 'secret row and field detail',
			storedVersion: 1,
			targetVersion: 2
		});
	const dispose = await installAbsoluteMobileShellSync(
		{
			clientId: 'native-client',
			fetch,
			issuer: 'https://app.example',
			principal: { namespace: 'principal-a' },
			redirectUri: 'com.example.app://auth/callback',
			onPrincipalChange: () => () => undefined,
			socketTicket: async () => 'ticket'
		},
		undefined,
		{
			clearBackground: async () => undefined,
			createStore: () => store,
			installLifecycle: async () => () => undefined,
			reportSchemaState: (state) => schemaStates.push(state)
		}
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(schemaStates).toEqual([
		{ state: 'preparing' },
		{
			code: 'INVALID_PLAN',
			state: 'failed',
			storedVersion: 1,
			targetVersion: 2
		}
	]);
	expect(JSON.stringify(schemaStates)).not.toContain('secret');
	dispose();
});

test('does not expose a locked partition and clears native work while signed out', async () => {
	let createdStore = 0;
	let backgroundClears = 0;
	const dispose = await installAbsoluteMobileShellSync(
		{
			clientId: 'native-client',
			fetch,
			issuer: 'https://app.example',
			principal: null,
			redirectUri: 'com.example.app://auth/callback',
			onPrincipalChange: () => () => undefined,
			socketTicket: async () => 'ticket'
		},
		{
			background: {
				endpoint: 'https://app.example/__absolute/sync/background',
				intervalMinutes: 15
			},
			socketTickets: true,
			storageSchema: {
				components: [{ id: '@absolutejs/app', version: 1 }]
			}
		},
		{
			clearBackground: async () => {
				backgroundClears += 1;
			},
			createStore: () => {
				createdStore += 1;

				return createMemorySyncLocalStore();
			},
			installLifecycle: async () => () => undefined,
			reload: () => undefined
		}
	);
	expect(createdStore).toBe(0);
	expect(getSyncClientRuntimeTransport()?.durable).toBeUndefined();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(backgroundClears).toBe(1);
	dispose();
});
