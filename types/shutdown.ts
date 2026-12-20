export type ShutdownConfig = {
	/** How long the app's `onStop` hooks get to finish once the drain
	 *  deadline has closed the connections. Default 10000.
	 *
	 *  Hooks run after the last connection is gone. When requests finish
	 *  early the hooks may use the rest of the drain deadline too, so a
	 *  shutdown takes at most the two together. */
	cleanupTimeoutMs?: number;
	/** How long requests already in flight get to finish after SIGTERM or
	 *  SIGINT, before their connections are closed. Default 10000.
	 *
	 *  Keep it and `cleanupTimeoutMs` together comfortably under the grace period whatever runs the process
	 *  allows before it sends SIGKILL — Kubernetes defaults to 30s. A
	 *  deadline longer than that one is not a longer drain, it is a drain
	 *  that gets killed halfway. */
	drainTimeoutMs?: number;
	/** How long to keep serving AFTER readiness starts reporting
	 *  `shutting-down`, before new connections are refused. Default 0.
	 *
	 *  Flipping readiness only helps if a probe can still reach the
	 *  endpoint, and refusing new connections is the first thing a drain
	 *  does — so without this the flip is unobservable over HTTP and a
	 *  balancer learns the process is leaving from failed connections
	 *  instead of a clean `unready`. Set it to however long yours takes to
	 *  deregister an unready backend. Ignored for SIGINT, which is an
	 *  operator at a terminal rather than a rollout. */
	readinessGraceMs?: number;
};
