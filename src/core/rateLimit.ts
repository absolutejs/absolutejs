import {
	extractIp,
	fixedWindow,
	memoryStore,
	type IpExtractOptions
} from '@absolutejs/rate-limit/core';

const DEFAULT_MAX_KEYS = 10_000;
export type RateLimitDecision = {
	allowed: boolean;
	limit: number;
	/** Requests left in this window, never below zero. */
	remaining: number;
	/** Seconds until the window resets, rounded up — what `Retry-After`
	 *  and `RateLimit-Reset` carry. */
	resetSeconds: number;
};

export type RateLimiterOptions = {
	limit: number;
	/** Most distinct keys held. Oldest windows are evicted first. */
	maxKeys?: number;
	/** A clock, for tests. */
	now?: () => number;
	windowMs: number;
};

export const clientKeyFor = (
	request: Request,
	address: string | undefined,
	policy: Omit<IpExtractOptions, 'connectionIp' | 'headers'> = {}
) =>
	extractIp({
		...policy,
		connectionIp: address ?? null,
		headers: request.headers
	});
export const createRateLimiter = ({
	limit,
	maxKeys = DEFAULT_MAX_KEYS,
	now = Date.now,
	windowMs
}: RateLimiterOptions) => {
	const algorithm = fixedWindow({
		periodMs: windowMs,
		requestsPerPeriod: limit
	});
	let stamp = 0;
	const store = memoryStore({ maxKeys, clock: () => stamp });

	return {
		check(key: string): RateLimitDecision {
			stamp = now();
			const result = algorithm.check(store, key, stamp);
			if (result instanceof Promise)
				throw new Error('Expected synchronous memory store');

			return {
				allowed: result.allowed,
				limit,
				remaining: result.remaining,
				resetSeconds: result.resetSec
			};
		},
		size: () => store.metrics?.().size ?? 0
	};
};
