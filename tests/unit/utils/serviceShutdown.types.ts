import { defineConfig } from '../../../src/utils/defineConfig';

/* Type-level checks, compiled by the repository type check (never run). A
 * workspace app is also a build config, and the two `shutdown` settings used
 * to rule each other out: an app could not set how long it drains. */

defineConfig({
	app: {
		entry: 'src/server.ts',
		shutdown: { cleanupTimeoutMs: 30_000, drainTimeoutMs: 10_000 }
	},
	both: {
		entry: 'src/server.ts',
		shutdown: { command: ['bun', 'stop.ts'], drainTimeoutMs: 10_000 }
	},
	off: { entry: 'src/server.ts', shutdown: false },
	proxy: {
		command: ['docker', 'compose', 'up'],
		kind: 'command',
		shutdown: ['docker', 'compose', 'down']
	}
});

defineConfig({
	proxy: {
		command: ['docker', 'compose', 'up'],
		kind: 'command',
		// @ts-expect-error a command has no requests to drain
		shutdown: { drainTimeoutMs: 10_000 }
	}
});
