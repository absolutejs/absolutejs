export type RateLimitRule = {
	limit: number;
	/** Path prefix this rule covers. The longest matching prefix wins, so
	 *  `/api/upload` can be stricter than `/api`. */
	path: string;
	windowMs?: number;
};

export type RateLimitConfig = {
	/** Requests per window for any path not covered by a rule. Leave it
	 *  out to limit only the paths `rules` names. */
	limit?: number;
	/** Most distinct client keys held at once. Default 10000. The oldest
	 *  are evicted, which is what keeps the limiter from becoming the
	 *  memory-exhaustion vector it exists to prevent. */
	maxKeys?: number;
	rules?: RateLimitRule[];
	/** Number of forwarded hops to consider, starting at the socket. Default zero. */
	trustedProxies?: number;
	/** Required for forwarding. Every trusted proxy must match one of these networks. */
	trustedProxyCidrs?: readonly string[];
	/** Single client address header overwritten by exactly one trusted proxy. */
	clientIpHeader?: string;
	/** IPv6 grouping prefix. Default 64. */
	ipv6Prefix?: number;
	/** @deprecated Omit to count by socket address. */
	trustProxy?: false;
	/** Window length in milliseconds. Default 60000. */
	windowMs?: number;
};
