import { expect, test } from 'bun:test';
import {
	createMemorySyncLocalStore,
	createSyncClient,
	syncSessionKey
} from '@absolutejs/sync/client';
import { getSyncClientRuntimeTransport } from '@absolutejs/sync/client/runtime';
import { installAbsoluteMobileShellSync } from '../../../src/mobile/shellSync';
import { openMobileSession } from '../../../src/mobile/mobileSyncSession';
import { createMobileSyncPolicy } from '../../../src/mobile/syncServer';

const fixture = () => {
	const identity: Record<
		'tenant' | 'actor' | 'account' | 'sessionId' | 'permissionRevision',
		string
	> = {
		account: 'account',
		actor: 'a',
		permissionRevision: '1',
		sessionId: 'sid',
		tenant: 'tenant'
	};
	const grant: import('../../../src/mobile/mobileSyncSession').MobileGrant = {
		identity,
		namespace: 'unique',
		readUntil: Date.now() + 60000,
		retry: 'review' as const
	};
	const state: { allowed: boolean; offline: boolean } = {
		allowed: true,
		offline: false
	};
	const policy = createMobileSyncPolicy({
		authenticate: async () => grant,
		authorize: async () => state.allowed
	});
	const cache = new Map<string, string>();
	const storage: import('../../../src/mobile/mobileSyncSession').LeaseStorage =
		{
			get: async (key: string) => cache.get(key) ?? null,
			remove: async (key: string) => {
				cache.delete(key);
			},
			set: async (key: string, value: string) => {
				cache.set(key, value);
			}
		};
	const fixtureStore = createMemorySyncLocalStore({
		protection: {
			prepare: async () => ({
				id: 'test',
				open: (v) => v,
				seal: (v) => v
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
	const input: Parameters<typeof openMobileSession>[0] = {
		origin: 'https://app.example',
		principal: 'a',
		request,
		signal: new AbortController().signal,
		storage,
		store
	};

	return { cache, grant, input, policy, state };
};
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
	grant.identity = { ...grant.identity, permissionRevision: '2' };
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
			principal: { namespace: 'a' },
			redirectUri: 'app://auth',
			fetch: (url, init) => input.request(String(url), init ?? {}),
			onPrincipalChange: (listener) => {
				notify = () => listener(null);

				return () => {};
			},
			socketTicket: async () => 'ticket'
		},
		{
			background: { endpoint: input.origin, intervalMinutes: 15 },
			socketTickets: true,
			storageSchema: { components: [] }
		},
		{
			storage: input.storage,
			clearBackground: async () => {},
			createStore: () => input.store,
			reload: () => {
				reloaded = true;
			},
			reportSchemaState: () => {}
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

test('a real offline Sync client retains previously verified rows until the original deadline', async () => {
	const { input, state, grant } = fixture();
	grant.readUntil = Date.now() + 650;
	const first = await openMobileSession(input);
	await first.store.transaction(first.namespace, 'readwrite', (tx) =>
		tx.putCollection('items', {
			collection: 'items',
			rows: [{ id: 'one' }],
			version: 1
		})
	);
	first.close();
	state.offline = true;
	const session = await openMobileSession(input);
	const client = createSyncClient({
		durable: {
			namespace: session.namespace,
			session,
			store: session.store
		},
		url: 'wss://unused.invalid'
	});
	const view = client.collection({ collection: 'items' });
	try {
		// Wait for protected hydration within the original verified lease.
		while (view.get().data.length === 0 && Date.now() < grant.readUntil) {
			await Bun.sleep(5);
		}
		expect(view.get().data).toEqual([{ id: 'one' }]);
		await expect(
			view.mutate({ args: {}, name: 'write' })
		).rejects.toThrow();
		expect(client.status().pending).toBe(0);
		await Bun.sleep(700);
		expect(view.get().data).toEqual([]);
		expect(client.status().connection).toBe('closed');
	} finally {
		client.close();
		session.close();
	}
});
test('delegates policy outages to Sync and clears the lease on explicit denial', async () => {
	const { input, cache } = fixture();
	let status = 200;
	const session = await openMobileSession({
		...input,
		request: (url, init) =>
			status === 200
				? input.request(url, init)
				: Promise.resolve(new Response(null, { status }))
	});
	try {
		for (status of [502, 503, 504]) {
			for (const action of ['connect', 'dispatch', 'commit'] as const)
				await expect(session.check(action)).rejects.toThrow(
					'Sync policy unavailable'
				);
			expect(session.valid()).toBe(true);
		}
		status = 200;
		await session.check('connect');
		status = 403;
		await expect(session.check('connect')).rejects.toThrow(
			'Mobile Sync denied'
		);
		expect(cache.size).toBe(0);
		expect(session.valid()).toBe(false);
	} finally {
		session.close();
	}
});

test('managed engine binds a trusted request and rejects a changed namespace or revision', async () => {
	const { policy, input, grant, state } = fixture();
	const { createSyncEngine, defineMutation, headlessSyncRoute } =
		await import('@absolutejs/sync/engine');
	const ctx = await policy.context(new Request(input.origin));
	let writes = 0;
	let locks = 0;
	const config = policy.engineOptions({
		fence: async () => {
			locks++;

			return true;
		},
		run: async (_, execute) => ({
			replayed: false,
			result: await execute({})
		})
	});
	const engine = createSyncEngine(config);
	engine.registerMutation(
		defineMutation({ name: 'change', handler: () => ++writes })
	);
	const route = headlessSyncRoute(engine, { resolveContext: () => ctx });
	const sessionKey = syncSessionKey(ctx.identity);
	const dispatch = () =>
		route({
			body: {
				mutations: [
					{ args: {}, name: 'change', operationId: 'stable' }
				],
				sessionKey,
				version: 2
			},
			query: {}
		});
	await expect(config.sessionKey({ ...ctx })).rejects.toThrow();
	expect((await dispatch()).mutations[0]?.status).toBe('ack');
	expect(locks).toBe(2);
	state.allowed = false;
	await expect(dispatch()).rejects.toThrow();
	state.allowed = true;
	const saved = grant.namespace;
	grant.namespace = 'new';
	await expect(dispatch()).rejects.toThrow();
	grant.namespace = saved;
	grant.identity = { ...grant.identity, permissionRevision: '2' };
	await expect(dispatch()).rejects.toThrow();
	expect(writes).toBe(1);
});
