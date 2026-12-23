import { syncSessionKey, type SyncIdentity } from '@absolutejs/sync/client';
import type { DurableMutationsOptions } from '@absolutejs/sync/engine';
import type { MobileGrant } from './mobileSyncSession';

export type MobileSyncPolicy = {
	authenticate: (request: Request) => Promise<MobileGrant>;
	authorize: (
		grant: Readonly<MobileGrant>,
		action: string,
		operation: unknown
	) => Promise<boolean>;
};
export type MobileSyncContext = Readonly<{
	identity: SyncIdentity;
	namespace: string;
}>;
export type MobileSyncTransactions = Required<
	Pick<DurableMutationsOptions<MobileSyncContext>, 'run' | 'fence'>
>;
export const createMobileSyncPolicy = (policy: MobileSyncPolicy) => {
	const resolve = async (
		request: Request,
		action: string,
		operation?: unknown,
		expected?: string
	) => {
		const verified = await policy.authenticate(request);
		const grant = Object.freeze({
			...verified,
			identity: Object.freeze({ ...verified.identity })
		});
		const key = syncSessionKey(grant.identity);
		if (
			!grant.namespace?.trim() ||
			grant.namespace.length > 490 ||
			!Number.isSafeInteger(grant.readUntil) ||
			grant.readUntil <= Date.now() ||
			grant.readUntil > Date.now() + 86400000 ||
			!['review', 'durable-receipts'].includes(grant.retry) ||
			(action !== 'open' && key !== expected) ||
			(await policy.authorize(grant, action, operation)) !== true ||
			grant.readUntil <= Date.now()
		)
			throw Error('Sync denied');

		return {
			identity: grant.identity,
			namespace: grant.namespace,
			readUntil: grant.readUntil,
			retry: grant.retry
		};
	};

	const requests = new WeakMap<
		object,
		{ bound: MobileSyncContext; request: Request }
	>();
	const context = async (request: Request) => {
		const grant = await resolve(request, 'open');
		const bound = Object.freeze({
			identity: grant.identity,
			namespace: grant.namespace
		});
		requests.set(bound, { bound, request });

		return bound;
	};
	const check = async (
		value: unknown,
		action: string,
		operation?: unknown
	) => {
		const binding =
			typeof value === 'object' && value !== null
				? requests.get(value)
				: undefined;
		if (!binding) throw Error('Verified mobile Sync context required');
		const { bound, request } = binding;
		const key = syncSessionKey(bound.identity);
		const current = await resolve(request, action, operation, key);
		if (current.namespace !== bound.namespace)
			throw Error('Mobile Sync namespace changed');

		return key;
	};
	const sessionKey = (value: unknown) => check(value, 'connect');
	const engineOptions = (transactions: MobileSyncTransactions) => {
		if (
			typeof transactions?.fence !== 'function' ||
			typeof transactions?.run !== 'function'
		)
			throw Error('Sync transaction fence and receipt runner required');

		return {
			durableMutations: {
				fence: transactions.fence,
				run: transactions.run,
				scope: sessionKey
			},
			sessionKey,
			authorizeSession: async (value: unknown, operation: unknown) => {
				await check(value, 'dispatch', operation);

				return true;
			}
		};
	};

	return {
		context,
		engineOptions,
		scope: async (
			request: Request,
			identity: SyncIdentity,
			operation: unknown
		) =>
			syncSessionKey(
				(
					await resolve(
						request,
						'dispatch',
						operation,
						syncSessionKey(identity)
					)
				).identity
			),
		session: async (request: Request) => {
			try {
				if (
					request.method !== 'POST' ||
					request.headers.get('content-type')?.split(';')[0] !==
						'application/json'
				)
					return new Response(null, { status: 400 });
				const { action, operation, key } = await request.json();
				if (
					![
						'open',
						'connect',
						'enqueue',
						'dispatch',
						'commit'
					].includes(action)
				)
					return new Response(null, { status: 400 });

				return Response.json(
					await resolve(request, action, operation, key),
					{ headers: { 'Cache-Control': 'no-store' } }
				);
			} catch {
				return new Response(null, { status: 403 });
			}
		}
	};
};
