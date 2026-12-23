import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

const PROBE = resolve(
	import.meta.dir,
	'../../fixtures/angular-zone/zoneProbe.ts'
);
const PROBE_PORT = 4648;

type ProbeResult = {
	asyncRoute: string;
	build: string;
	downleveledNote: string | null;
	errorHandler: string;
	instanceofChecks: {
		asyncResult: boolean;
		plainThenable: boolean;
		zoneAware: boolean;
	};
	nativeAsyncNote: string | null;
	promiseName: string;
	rewriter: string;
	runtimePlugin: string;
	syncRoute: string;
};

const isProbeResult = (value: unknown): value is ProbeResult =>
	typeof value === 'object' &&
	value !== null &&
	'asyncRoute' in value &&
	'promiseName' in value;

const runProbe = async () => {
	const child = Bun.spawn(['bun', PROBE, String(PROBE_PORT)], {
		cwd: resolve(import.meta.dir, '../../..'),
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text()
	]);
	await child.exited;
	const line = stdout
		.split('\n')
		.find((candidate) => candidate.startsWith('{"asyncRoute"'));
	if (!line) throw new Error(`zone probe printed no result:\n${stderr}`);
	const parsed: unknown = JSON.parse(line);
	if (!isProbeResult(parsed)) throw new Error(`bad probe output: ${line}`);

	return parsed;
};

describe('Angular zone.js runtime on Bun', () => {
	test('async Elysia routes still answer and zone SSR waits for downleveled async', async () => {
		const result = await runProbe();

		expect(result.promiseName).toBe('ZoneAwarePromise');
		// Without the Bun.serve wrapper this is Bun's "Welcome to Bun!" page.
		expect(result.asyncRoute).toBe('{"ok":true}');
		expect(result.syncRoute).toBe('sync');
		// Native async/await resumes outside the zone: SSR misses the update.
		expect(result.nativeAsyncNote).toBe('pending');
		expect(result.downleveledNote).toBe('resolved after await');
	}, 60_000);

	test('Bun APIs that need a native promise from a callback take a ZoneAwarePromise', async () => {
		const result = await runProbe();

		// Unwrapped, each of these fails with zone.js loaded: the build
		// "Could not resolve", the error page Bun's own, and the rewriter's
		// change dropped. A runtime plugin cannot be wrapped; its async
		// callback (the documented form) works.
		expect(result.build).toBe('built');
		expect(result.runtimePlugin).toBe('loaded');
		expect(result.errorHandler).toBe('handled');
		expect(result.rewriter).toBe('<p>rewritten</p>');
	}, 60_000);

	test('an async function result is still instanceof Promise', async () => {
		const result = await runProbe();

		// Svelte's server renderer checks `instanceof Promise`; without the
		// widened check an `await` in an island rendered nothing.
		expect(result.instanceofChecks).toEqual({
			asyncResult: true,
			plainThenable: false,
			zoneAware: true
		});
	}, 60_000);
});
