import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getAvailablePort } from '../../helpers/ports';

/* The production path on whatever platform runs it: `absolute prepare` builds
 * the example app, `bun server.js` serves the build, and every framework's
 * page answers with its client bundle reachable. Nothing here is specific to
 * one platform. It exists so the Windows job in .github/workflows/ci.yml runs
 * a real build and a real server rather than only the unit suite, whose
 * fixtures assume POSIX paths in places. */

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = resolve(PROJECT_ROOT, 'src', 'cli', 'index.ts');
const SERVER_ENTRY = resolve(PROJECT_ROOT, 'example', 'server.ts');
const CONFIG_PATH = resolve(PROJECT_ROOT, 'example', 'absolute.config.ts');
const START_BUDGET_MS = 30_000;
const POLL_INTERVAL_MS = 50;
const PAGES = ['/', '/react', '/svelte', '/vue', '/angular', '/htmx'];
const SCRIPT_SRC = /<script[^>]*\ssrc="(\/[^"]+\.js)"/g;

const readOutput = (stream: ReturnType<typeof Bun.spawn>['stdout']) =>
	typeof stream === 'number' || stream === undefined
		? Promise.resolve('')
		: new Response(stream).text();

const tryFetch = async (url: string) => {
	try {
		return await fetch(url, { signal: AbortSignal.timeout(1_000) });
	} catch {
		return null;
	}
};

const waitForServer = async (url: string, exited: Promise<number>) => {
	let exitCode: number | undefined;
	void exited.then((code) => {
		exitCode = code;

		return code;
	});
	const startedAt = performance.now();
	while (performance.now() - startedAt < START_BUDGET_MS) {
		if (exitCode !== undefined)
			throw new Error(`server exited before answering (${exitCode})`);
		const response = await tryFetch(url);
		if (response) return response;
		await Bun.sleep(POLL_INTERVAL_MS);
	}
	throw new Error(`server did not answer within ${START_BUDGET_MS} ms`);
};

let serverProcess: ReturnType<typeof Bun.spawn> | undefined;
let outdir: string | undefined;

afterAll(async () => {
	if (serverProcess) {
		serverProcess.kill();
		await serverProcess.exited;
	}
	if (outdir) await rm(outdir, { force: true, recursive: true });
});

describe('production build and serve on this platform', () => {
	test('prepares the example app and serves every framework page', async () => {
		// The build directory has to sit inside the project.
		const stagingRoot = resolve(PROJECT_ROOT, '.test-builds');
		await mkdir(stagingRoot, { recursive: true });
		outdir = await mkdtemp(join(stagingRoot, 'platform-smoke-'));
		const env: Record<string, string | undefined> = {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			TELEMETRY_OFF: '1'
		};

		const prepare = Bun.spawn(
			[
				process.execPath,
				'run',
				CLI_PATH,
				'prepare',
				SERVER_ENTRY,
				'--outdir',
				outdir,
				'--config',
				CONFIG_PATH
			],
			{ cwd: PROJECT_ROOT, env, stderr: 'pipe', stdout: 'pipe' }
		);
		const [prepareExit, prepareStdout, prepareStderr] = await Promise.all([
			prepare.exited,
			readOutput(prepare.stdout),
			readOutput(prepare.stderr)
		]);
		expect(
			prepareExit,
			`prepare failed:\n${prepareStdout}\n${prepareStderr}`
		).toBe(0);

		const port = await getAvailablePort();
		serverProcess = Bun.spawn(
			[process.execPath, join(outdir, 'server.js')],
			{
				cwd: PROJECT_ROOT,
				env: {
					...env,
					ABSOLUTE_BUILD_DIR: outdir,
					ABSOLUTE_INSTANCE_MANAGED: '1',
					HOST: '127.0.0.1',
					PORT: String(port)
				},
				stderr: 'pipe',
				stdout: 'pipe'
			}
		);
		const baseUrl = `http://127.0.0.1:${port}`;
		await waitForServer(`${baseUrl}/`, serverProcess.exited).catch(
			async (error) => {
				serverProcess?.kill();
				const [stdout, stderr] = await Promise.all([
					readOutput(serverProcess?.stdout),
					readOutput(serverProcess?.stderr)
				]);
				throw new Error(`${error}\n${stdout}\n${stderr}`);
			}
		);

		const pages = await Promise.all(
			PAGES.map(async (path) => {
				const response = await fetch(`${baseUrl}${path}`);

				return {
					body: await response.text(),
					path,
					status: response.status
				};
			})
		);
		expect(
			Object.fromEntries(pages.map(({ path, status }) => [path, status]))
		).toEqual(Object.fromEntries(PAGES.map((path) => [path, 200])));

		// A Windows path separator leaking into a manifest or an import would
		// show up here as a script URL the server cannot answer.
		const scripts = [
			...new Set(
				pages.flatMap(({ body }) =>
					[...body.matchAll(SCRIPT_SRC)].map((match) => match[1])
				)
			)
		];
		expect(scripts.length).toBeGreaterThan(0);
		expect(scripts.filter((src) => src?.includes('\\'))).toEqual([]);
		const scriptStatuses = await Promise.all(
			scripts.map(async (src) => {
				const response = await fetch(`${baseUrl}${src}`);
				await response.arrayBuffer();

				return [src, response.status];
			})
		);
		expect(Object.fromEntries(scriptStatuses)).toEqual(
			Object.fromEntries(scripts.map((src) => [src, 200]))
		);
	}, 300_000);
});
