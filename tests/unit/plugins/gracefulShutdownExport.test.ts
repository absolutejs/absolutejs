import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { gracefulShutdown } from '../../../src/plugins/index';
import { shutdown } from '../../../src/plugins/shutdown';

/* The public name must be the very drain `prepare()` mounts, which
 * tests/integration/server/shutdown-runs-onstop.test.ts exercises with a
 * real process and a real signal; a second implementation here would be
 * untested by that. */
describe('gracefulShutdown export', () => {
	test('is the drain prepare() mounts', () => {
		expect(gracefulShutdown).toBe(shutdown);
	});

	test('mounts on a plain Elysia server, or not at all when disabled', () => {
		expect(
			new Elysia().use(gracefulShutdown({ drainTimeoutMs: 1_000 }))
		).toBeInstanceOf(Elysia);
		expect(new Elysia().use(gracefulShutdown(false))).toBeInstanceOf(
			Elysia
		);
	});
});
