import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* The data cache on a clustered production server (two workers sharing
 * the port, Linux). The data is a file every worker reads through
 * `cached()`, so each worker keeps its own copy. A change made through
 * one worker calls `revalidateTag`; every answer afterwards, from either
 * worker, shows the new data, and so does every open page (live pages),
 * whichever worker holds its stream. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PORT = 4561;
const BASE = `http://localhost:${PORT}`;
const READY_ATTEMPTS = 80;
const SETUP_TIMEOUT_MS = 300_000;
const READY_INTERVAL_MS = 250;
const SAMPLES = 24;

const SERVER_TS = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Elysia, t } from 'elysia';
import { cached, networking, prepare, revalidateTag } from '@absolutejs/absolute';

const { absolutejs } = await prepare();
const file = join(process.cwd(), 'data.txt');
const worker = process.env.ABSOLUTE_CLUSTER_WORKER ?? '0';
const readVersion = cached(async () => readFileSync(file, 'utf-8').trim(), {
	key: 'version',
	tags: ['version']
});

export const server = new Elysia()
	.use(absolutejs)
	.get('/health', () => 'ok')
	.get('/value', async () => ({ version: await readVersion(), worker }))
	.get('/plain', async () =>
		new Response(
			\`<!doctype html><html><head><title>Version</title></head><body><p id="version">\${await readVersion()}</p></body></html>\`,
			{ headers: { 'content-type': 'text/html; charset=utf-8' } }
		)
	)
	.post(
		'/api/version',
		{ body: t.Object({ version: t.String() }) },
		async ({ body }) => {
			writeFileSync(file, body.version);
			await revalidateTag('version');

			return { worker };
		}
	)
	.use(networking);
`;

const PAGE_TSX = `export const Home = () => <p>home</p>;
`;

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
let browser: Browser | undefined;
let serverLog = '';

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter((name) => name !== '@absolutejs' && name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(repoRoot, join(target, '@absolutejs', 'absolute'))
	]);
};

const writeProject = async (projectRoot: string) => {
	await mkdir(join(projectRoot, 'react/pages'), { recursive: true });
	await Promise.all([
		writeFile(
			join(projectRoot, 'package.json'),
			JSON.stringify({
				name: 'data-cache-fixture',
				private: true,
				type: 'module'
			})
		),
		writeFile(
			join(projectRoot, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					jsx: 'react-jsx',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					target: 'ESNext'
				}
			})
		),
		writeFile(
			join(projectRoot, 'absolute.config.ts'),
			`import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	cluster: { workers: 2 },
	live: true,
	reactDirectory: './react'
});
`
		),
		writeFile(join(projectRoot, 'server.ts'), SERVER_TS),
		writeFile(join(projectRoot, 'react/pages/Home.tsx'), PAGE_TSX),
		writeFile(join(projectRoot, 'data.txt'), 'v1')
	]);
};

const waitForServer = async () => {
	for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
		const ready = await fetch(`${BASE}/health`, {
			signal: AbortSignal.timeout(READY_INTERVAL_MS * 4)
		})
			.then((response) => response.ok)
			.catch(() => false);
		if (ready) return;
		await Bun.sleep(READY_INTERVAL_MS);
	}
	throw new Error(`production server did not start:\n${serverLog}`);
};

const readChunks = async (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	decoder: TextDecoder
): Promise<void> => {
	const { done, value } = await reader.read();
	if (done) return undefined;
	serverLog += decoder.decode(value);

	return readChunks(reader, decoder);
};

const drain = async (stream: ReadableStream<Uint8Array> | null) => {
	if (!stream) return;
	await readChunks(stream.getReader(), new TextDecoder());
};

/* A new connection each time, so the kernel spreads the requests over
 * the workers rather than one kept-alive socket reaching one of them. */
const fresh = (path: string, init: RequestInit = {}) =>
	fetch(`${BASE}${path}`, {
		...init,
		headers: { ...init.headers, connection: 'close' }
	});

const sample = async () => {
	const answers: { version: string; worker: string }[] = [];
	for (let index = 0; index < SAMPLES; index += 1) {
		const answer: { version: string; worker: string } = await fresh(
			'/value'
		).then((response) => response.json());
		answers.push(answer);
	}

	return answers;
};

const setVersion = async (version: string) => {
	const response = await fresh('/api/version', {
		body: JSON.stringify({ version }),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	});
	expect(response.ok).toBe(true);
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-data-cache-'));
	await linkNodeModules(root);
	await writeProject(root);
	server = Bun.spawn(
		['bun', CLI_ENTRY, 'start', 'server.ts', '--outdir', 'start-build'],
		{
			cwd: root,
			env: {
				...process.env,
				ABSOLUTE_SECRET: 'data-cache-test-secret-0123456789abcdef',
				NODE_ENV: 'production',
				PORT: String(PORT),
				TELEMETRY_OFF: '1'
			},
			stderr: 'pipe',
			stdout: 'pipe'
		}
	);
	void drain(server.stdout instanceof ReadableStream ? server.stdout : null);
	void drain(server.stderr instanceof ReadableStream ? server.stderr : null);
	await waitForServer();
	browser = process.env.ABSOLUTE_TEST_BROWSER_CDP
		? await chromium.connectOverCDP(process.env.ABSOLUTE_TEST_BROWSER_CDP)
		: await chromium.launch({ args: ['--no-sandbox'], headless: true });
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close().catch(() => undefined);
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

describe('the data cache on a clustered server', () => {
	test('both workers answer, each from its own cached copy', async () => {
		const answers = await sample();
		expect(new Set(answers.map(({ worker }) => worker)).size).toBe(2);
		expect(new Set(answers.map(({ version }) => version))).toEqual(
			new Set(['v1'])
		);
		// Changed behind the cache's back: still the cached copy, in both.
		await writeFile(join(root, 'data.txt'), 'unseen');
		const cachedAnswers = await sample();
		expect(new Set(cachedAnswers.map(({ version }) => version))).toEqual(
			new Set(['v1'])
		);
	}, 60_000);

	test('revalidateTag through one worker clears the copy in every worker', async () => {
		await setVersion('v2');
		const answers = await sample();
		expect(new Set(answers.map(({ worker }) => worker)).size).toBe(2);
		expect(new Set(answers.map(({ version }) => version))).toEqual(
			new Set(['v2'])
		);
	}, 60_000);

	test('open pages refresh whichever worker holds their stream', async () => {
		if (!browser) throw new Error('no browser');
		const contexts = await Promise.all(
			Array.from({ length: 4 }, () => browser?.newContext())
		);
		const pages = await Promise.all(
			contexts.map(async (context) => {
				if (!context) throw new Error('no context');
				const page = await context.newPage();
				await page.goto(`${BASE}/plain`);
				await page
					.waitForLoadState('networkidle')
					.catch(() => undefined);

				return page;
			})
		);
		await setVersion('v3');
		await Promise.all(
			pages.map((page) =>
				page.waitForFunction(
					() =>
						document.querySelector('#version')?.textContent === 'v3'
				)
			)
		);
		await Promise.all(contexts.map((context) => context?.close()));
	}, 60_000);
});
