import { syncSessionKey, type SyncIdentity } from '@absolutejs/sync/client';
import type { MobileGrant } from './mobileSyncSession';

export type MobileSyncPolicy = {
	authenticate: (request: Request) => Promise<MobileGrant>;
	authorize: (
		grant: Readonly<MobileGrant>,
		action: string,
		operation: unknown
	) => Promise<boolean>;
};
export const createMobileSyncPolicy = (policy: MobileSyncPolicy) => {
	const resolve = async (
		request: Request,
		action: string,
		operation?: unknown,
		expected?: string
	) => {
		const grant = await policy.authenticate(request);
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

	return {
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
