import {
	openSyncSession,
	syncSessionKey,
	type SyncSessionOptions,
	type SyncIdentity,
	type SyncLocalStore
} from '@absolutejs/sync/client';

export type MobileGrant = {
	identity: SyncIdentity;
	namespace: string;
	readUntil: number;
	retry: 'review' | 'durable-receipts';
};
export type LeaseStorage = {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	remove(key: string): Promise<void>;
};
export const leaseKey = 'absolute.mobile.sync.47';
export const openMobileSession = async (input: {
	principal: string;
	foreground?: boolean;
	origin: string;
	store: SyncLocalStore;
	storage: LeaseStorage;
	signal: AbortSignal;
	request: (url: string, init: RequestInit) => Promise<Response>;
	createId?: () => string;
}) => {
	const { storage, principal, signal, origin } = input;
	if (!principal || new URL(origin).protocol !== 'https:')
		throw Error('Verified Sync origin required');
	const endpoint = new URL('/__absolute/sync/session', origin).href;
	const active: { session?: Awaited<ReturnType<typeof openSyncSession>> } =
		{};
	const deny = async () => {
		active.session?.close();
		await storage.remove(leaseKey);
		throw Error(
			'Mobile Sync denied. Configure the verified session endpoint.'
		);
	};
	const ask = async (action: string, key?: string, operation?: unknown) => {
		const body = JSON.stringify({ action, key, operation });
		const timer = new AbortController();
		const stop = () => timer.abort();
		signal.addEventListener('abort', stop, { once: true });
		const timeout = setTimeout(stop, 8000);
		try {
			if (signal.aborted) throw Error('Sync closed');
			const response = await input
				.request(endpoint, {
					body,
					cache: 'no-store',
					headers: { 'Content-Type': 'application/json' },
					method: 'POST',
					redirect: 'error',
					signal: timer.signal
				})
				.catch(() => null);
			if (!response || [502, 503, 504].includes(response.status))
				return null;
			if (response.status !== 200 || response.redirected) {
				return deny();
			}
			const result: MobileGrant | null = await response
				.json()
				.catch(() => null);
			if (
				!result ||
				!result.identity ||
				typeof result.namespace !== 'string' ||
				!result.namespace.trim() ||
				!Number.isSafeInteger(result.readUntil) ||
				!['review', 'durable-receipts'].includes(result.retry)
			)
				return deny();

			return result;
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener('abort', stop);
		}
	};
	const live = await ask('open');
	const saved = live
		? undefined
		: JSON.parse((await storage.get(leaseKey)) ?? 'null');
	const grant: MobileGrant =
		live ??
		(saved?.principal === principal &&
		saved.origin === origin &&
		Date.now() >= saved.savedAt
			? saved.grant
			: null);
	if (!grant || signal.aborted)
		throw Error('Verified mobile Sync lease unavailable');
	const key = syncSessionKey(grant.identity);
	// A rejected connect destroys the underlying client and all leased rows.
	// Only wait for permission on the foreground connection, never on a write.
	let waiting: Promise<MobileGrant | null> | undefined;
	const connect: (delay?: number) => Promise<MobileGrant | null> = async (
		delay = 1000
	) => {
		const current = active.session;
		if (!current?.valid()) return null;
		const result = await ask('connect', key);
		if (result || !current.valid()) return result;
		await new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				current.signal.removeEventListener('abort', finish);
				resolve();
			};
			const timer = setTimeout(finish, delay);
			current.signal.addEventListener('abort', finish, { once: true });
		});

		return connect(Math.min(delay * 2, 30000));
	};
	const verify: SyncSessionOptions['verify'] = async (
		_,
		action,
		until,
		operation
	) => {
		if (action === 'read') return Date.now() < until;
		const current =
			input.foreground && action === 'connect'
				? await (waiting ??= connect().finally(() => {
						waiting = undefined;
					}))
				: await ask(action, key, operation);
		if (!current) return false;
		if (
			syncSessionKey(current.identity) !== key ||
			current.namespace !== grant.namespace ||
			current.readUntil < until ||
			current.retry !== grant.retry
		)
			await deny();

		return true;
	};
	const session = await openSyncSession({
		createId: input.createId,
		identity: grant.identity,
		namespace: grant.namespace,
		readUntil: grant.readUntil,
		retry: grant.retry,
		signal,
		store: input.store,
		verify
	});
	active.session = session;
	if (live)
		await storage
			.set(
				leaseKey,
				JSON.stringify({
					grant,
					origin,
					principal,
					savedAt: Date.now()
				})
			)
			.catch((error) => {
				session.close();
				throw error;
			});
	if (signal.aborted) {
		await session.logout();
		await storage.remove(leaseKey);
		throw Error('Sync closed');
	}

	return session;
};
