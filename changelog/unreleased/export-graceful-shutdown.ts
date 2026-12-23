import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: "The drain `prepare()` installs for framework apps (finish in-flight requests on SIGTERM/SIGINT, flip readiness first, hard deadlines, conventional exit codes) was only reachable through `prepare()`. A plain Elysia server, such as a sidecar or an internal API started with `.listen()`, had no supported way to use it. Run as PID 1 in a container without a signal handler, such a server ignores SIGTERM and is killed only when the orchestrator's grace period runs out, dropping every request it holds. It is now exported as `gracefulShutdown`: `new Elysia().use(gracefulShutdown({ drainTimeoutMs: 30_000 })).listen(port)`. It takes the same options as the `shutdown` config, or `false` to mount nothing.",
	kind: 'added',
	summary:
		'gracefulShutdown drains any Elysia server on SIGTERM, not only framework apps',
	symbols: ['gracefulShutdown']
};
