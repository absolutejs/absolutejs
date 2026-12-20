import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/* Elysia runs `onStop` from `app.stop()`, not from `app.server.stop()`. The
 * shutdown used the second, so an app's own cleanup never ran on a real
 * shutdown and nothing said so. Only a real process with a real signal shows
 * it, and an event stream left open is the case that has to work: it never
 * finishes on its own. */

const PROJECT_ROOT = resolve(import.meta.dir, '../../..');
const SIGTERM_EXIT_CODE = 143;
const TEST_TIMEOUT_MS = 30_000;

let directory = '';
let entry = '';

beforeAll(async () => {
	// Inside the repository, so the bare `elysia` is the plugins' own.
	const parent = resolve(PROJECT_ROOT, '.test-builds');
	await mkdir(parent, { recursive: true });
	directory = await mkdtemp(join(parent, 'shutdown-onstop-'));
	entry = join(directory, 'server.ts');
	await writeFile(
		entry,
		`import { Elysia } from 'elysia';
import { shutdown } from ${JSON.stringify(resolve(PROJECT_ROOT, 'src/plugins/shutdown.ts'))};

const app = new Elysia()
	.get('/', () => 'ok')
	.get('/stream', async function* () {
		yield 'open';
		await new Promise(() => {});
	})
	.use(
		shutdown({
			cleanupTimeoutMs: Number(process.env.CLEANUP_MS),
			drainTimeoutMs: 300
		})
	)
	.onStop(() => {
		throw new Error('a broken hook');
	})
	.onStop(async () => {
		console.log('cleanup started');
		await Bun.sleep(Number(process.env.HOOK_MS));
		console.log('cleanup finished');
	})
	.listen(0);
console.log('port ' + app.server!.port);
`
	);
});

afterAll(() => rm(directory, { force: true, recursive: true }));

const start = async (cleanupMs: number, hookMs: number) => {
	const proc = Bun.spawn([process.execPath, entry], {
		env: {
			...process.env,
			CLEANUP_MS: String(cleanupMs),
			HOOK_MS: String(hookMs),
			NODE_ENV: 'production'
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	let output = '';
	const listening = Promise.withResolvers<string>();
	const collect = async () => {
		const decoder = new TextDecoder();
		for await (const chunk of proc.stdout) {
			output += decoder.decode(chunk, { stream: true });
			const port = /port (\d+)/u.exec(output)?.[1];
			if (port) listening.resolve(port);
		}
	};
	const read = collect();
	const errors = new Response(proc.stderr).text();

	return {
		origin: `http://localhost:${await listening.promise}`,
		proc,
		finished: async () => {
			const code = await proc.exited;
			await read;

			return { code, output: output + (await errors) };
		}
	};
};

describe('a signalled app', () => {
	test(
		'runs its onStop hooks, past one that throws',
		async () => {
			const { finished, origin, proc } = await start(5_000, 50);
			await (await fetch(origin)).text();
			proc.kill('SIGTERM');
			const { code, output } = await finished();

			expect(output).toContain('cleanup finished');
			expect(output).toContain('a broken hook');
			expect(code).toBe(SIGTERM_EXIT_CODE);
		},
		TEST_TIMEOUT_MS
	);

	test(
		'runs them with an event stream still open',
		async () => {
			const { finished, origin, proc } = await start(5_000, 400);
			const stream = await fetch(`${origin}/stream`);
			await stream.body?.getReader().read();
			proc.kill('SIGTERM');
			const { code, output } = await finished();

			expect(output).toContain('closing what is left');
			expect(output).toContain('cleanup finished');
			expect(code).toBe(SIGTERM_EXIT_CODE);
		},
		TEST_TIMEOUT_MS
	);

	test(
		'exits when a hook never finishes',
		async () => {
			const { finished, origin, proc } = await start(200, 60_000);
			await (await fetch(origin)).text();
			proc.kill('SIGTERM');
			const { code, output } = await finished();

			expect(output).toContain('cleanup did not finish');
			expect(code).toBe(SIGTERM_EXIT_CODE);
		},
		TEST_TIMEOUT_MS
	);

	test(
		'a second signal still exits while a hook runs',
		async () => {
			const { finished, origin, proc } = await start(60_000, 60_000);
			await (await fetch(origin)).text();
			proc.kill('SIGTERM');
			await Bun.sleep(150);
			proc.kill('SIGTERM');
			const { code, output } = await finished();

			expect(output).toContain('exiting now');
			expect(code).toBe(SIGTERM_EXIT_CODE);
		},
		TEST_TIMEOUT_MS
	);
});
