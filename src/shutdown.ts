/* Published as `@absolutejs/absolute/shutdown`: the drain `prepare()` mounts
 * for framework apps, for any other Elysia server -- a sidecar, an internal
 * API -- to finish in-flight requests on SIGTERM.
 *
 * Its own entry point, not a re-export of the root: a server that only
 * wants a drain should not load the framework to get one (measured: the
 * root costs ~170 ms and ~40 MB at startup; this costs neither). The root
 * export stays for apps that already import the framework. */
export { shutdown as gracefulShutdown } from './plugins/shutdown';
export type { ShutdownConfig } from '../types/shutdown';
