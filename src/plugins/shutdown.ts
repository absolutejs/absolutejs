/* Graceful shutdown, mounted as a plugin so it can reach the app.
 *
 * `prepare()` returns a plugin; the app calls `.listen()`. So the framework
 * never holds the running app directly — but `onStart` hands it over. The app
 * is what gets stopped, not `app.server`: only `app.stop()` runs `onStop`.
 *
 * Production only. In dev the server is restarted constantly by HMR and the
 * dev CLI already owns that lifecycle; draining each rebuild would add a
 * wait to every restart and fight the hand-off, for a shutdown nobody is
 * watching. */

import { Elysia } from 'elysia';
import { installGracefulShutdown } from '../core/gracefulShutdown';
import { isShuttingDown } from '../core/shutdownState';
import type { ShutdownConfig } from '../../types/shutdown';

export const shutdown = (config: boolean | ShutdownConfig | undefined) => {
	if (config === false)
		return new Elysia({ name: 'absolutejs-shutdown-disabled' });
	const given: ShutdownConfig = typeof config === 'object' ? config : {};

	return new Elysia({ name: 'absolutejs-shutdown' }).onStart((app) => {
		const { remove } = installGracefulShutdown({
			cleanupTimeoutMs: given.cleanupTimeoutMs,
			drainTimeoutMs: given.drainTimeoutMs,
			readinessGraceMs: given.readinessGraceMs,
			app: () => app
		});
		/* A server that stops without the process ending — an embedder
		 * running several, a test — must not leave its handlers behind. In
		 * a shutdown they stay: a second signal still has to exit while the
		 * app's other hooks run. */
		app.onStop(() => {
			if (!isShuttingDown()) remove();
		});
	});
};
