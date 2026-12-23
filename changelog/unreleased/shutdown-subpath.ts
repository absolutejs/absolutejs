import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail:
		"`gracefulShutdown` is also published on its own subpath, `@absolutejs/absolute/shutdown`. Importing it from the package root loads the whole framework (about 170 ms and 40 MB at startup) just to drain a plain Elysia server, such as a sidecar or an internal API, on SIGTERM. The subpath brings only the drain itself. The root export stays for apps that already import the framework.",
	kind: 'added',
	summary: 'gracefulShutdown on its own subpath, @absolutejs/absolute/shutdown, without loading the framework'
};
