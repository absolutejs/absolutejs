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
import { chromium, type Browser, type Page } from 'playwright';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* Live pages in a production build, in real browsers: pages in each
 * framework (and a page with none) show a list read with
 * `cacheTag('todos')`; a POST elsewhere adds to it and calls
 * `revalidateTag('todos')`; every open page shows the new item without
 * reloading, in two separate browsers. A page that read another tag is
 * left alone. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PORT = 4559;
const BASE = `http://localhost:${PORT}`;
/* 60 s for the production build and boot: CI builds this app in 11-14 s,
 * which a 15 s budget (60 attempts) left no margin for. */
const READY_ATTEMPTS = 240;
const SETUP_TIMEOUT_MS = 300_000;
const READY_INTERVAL_MS = 250;
const QUIET_MS = 1_500;

const SERVER_TS = `import { Elysia, t } from 'elysia';
import {
	asset,
	cacheTag,
	networking,
	prepare,
	revalidatePath,
	revalidateTag
} from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { Todos } from './react/pages/Todos';
import SvelteTodos from './svelte/pages/SvelteTodos.svelte';
import VueTodos from './vue/pages/VueTodos.vue';
import type * as AngularTodosPage from './angular/pages/angular-todos';

const todos: string[] = ['first'];
let banner = 'hello';
const renders: Record<string, number> = {};

const readTodos = () => {
	cacheTag('todos');

	return [...todos];
};

const rendered = (path: string) => {
	renders[path] = (renders[path] ?? 0) + 1;

	return renders[path];
};

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({
			Page: Todos,
			index: asset(manifest, 'TodosIndex'),
			props: { todos: readTodos() }
		})
	)
	.get('/svelte', () =>
		handleSveltePageRequest<typeof SvelteTodos>({
			indexPath: asset(manifest, 'SvelteTodosIndex'),
			pagePath: asset(manifest, 'SvelteTodos'),
			props: { todos: readTodos() }
		})
	)
	.get('/vue', () =>
		handleVuePageRequest<typeof VueTodos>({
			indexPath: asset(manifest, 'VueTodosIndex'),
			pagePath: asset(manifest, 'VueTodos'),
			props: { todos: readTodos() }
		})
	)
	.get('/angular', () =>
		handleAngularPageRequest<AngularTodosPage.Context>({
			indexPath: asset(manifest, 'AngularTodosIndex'),
			pagePath: asset(manifest, 'AngularTodos'),
			requestContext: { todos: readTodos() }
		})
	)
	.get(
		'/plain',
		() =>
			new Response(
				\`<!doctype html><html><head><title>Plain</title></head><body><input id="draft"><ul id="todos">\${readTodos().map((todo) => \`<li>\${todo}</li>\`).join('')}</ul></body></html>\`,
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }
			)
	)
	.get('/other', () => {
		cacheTag('other');
		const count = rendered('/other');

		return new Response(
			\`<!doctype html><html><head><title>Other</title></head><body><p id="renders">\${count}</p></body></html>\`,
			{ headers: { 'content-type': 'text/html; charset=utf-8' } }
		);
	})
	.get('/health', () => 'ok')
	.get('/banner', () =>
		new Response(
			\`<!doctype html><html><head><title>Banner</title></head><body><p id="banner">\${banner}</p></body></html>\`,
			{ headers: { 'content-type': 'text/html; charset=utf-8' } }
		)
	)
	.post(
		'/api/banner',
		{ body: t.Object({ text: t.String() }) },
		async ({ body }) => {
			banner = body.text;
			await revalidatePath('/banner');

			return { banner };
		}
	)
	.post(
		'/api/todos',
		{ body: t.Object({ title: t.String() }) },
		async ({ body }) => {
			todos.push(body.title);
			await revalidateTag('todos');

			return { count: todos.length };
		}
	)
	.use(networking);
`;

const TODOS_TSX = `type TodosProps = { todos: string[] };

export const Todos = ({ todos }: TodosProps) => (
	<html>
		<head>
			<title>Todos</title>
		</head>
		<body>
			<input id="draft" />
			<ul id="todos">
				{todos.map((todo) => (
					<li key={todo}>{todo}</li>
				))}
			</ul>
		</body>
	</html>
);
`;

const TODOS_SVELTE = `<script lang="ts">
	type Props = { todos: string[] };
	const { todos }: Props = $props();
</script>

<ul id="todos">
	{#each todos as todo (todo)}<li>{todo}</li>{/each}
</ul>
`;

const TODOS_VUE = `<script setup lang="ts">
defineProps<{ todos: string[] }>();
</script>

<template>
	<ul id="todos">
		<li v-for="todo in todos" :key="todo">{{ todo }}</li>
	</ul>
</template>
`;

const TODOS_ANGULAR = `import { Component } from '@angular/core';
import { usePageData } from '@absolutejs/absolute/angular';

export type Context = { todos: string[] };

@Component({
	selector: 'angular-todos',
	standalone: true,
	template: \`
		<ul id="todos">
			@for (todo of data().todos; track todo) {
				<li>{{ todo }}</li>
			}
		</ul>
		@defer (hydrate never) {
			<p id="never-count">{{ data().todos.length }} todos</p>
		}
	\`
})
export class AngularTodosComponent {
	// A signal, so a refresh updates the page in place.
	readonly data = usePageData<Context>();
}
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
	await Promise.all(
		['react/pages', 'svelte/pages', 'vue/pages', 'angular/pages'].map(
			(dir) => mkdir(join(projectRoot, dir), { recursive: true })
		)
	);
	await Promise.all([
		writeFile(
			join(projectRoot, 'package.json'),
			JSON.stringify({
				name: 'live-pages-fixture',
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
	angularDirectory: './angular',
	buildDirectory: './build',
	live: true,
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`
		),
		writeFile(join(projectRoot, 'server.ts'), SERVER_TS),
		writeFile(join(projectRoot, 'react/pages/Todos.tsx'), TODOS_TSX),
		writeFile(
			join(projectRoot, 'svelte/pages/SvelteTodos.svelte'),
			TODOS_SVELTE
		),
		writeFile(join(projectRoot, 'vue/pages/VueTodos.vue'), TODOS_VUE),
		writeFile(
			join(projectRoot, 'angular/pages/angular-todos.ts'),
			TODOS_ANGULAR
		)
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

const addTodo = async (title: string) => {
	const response = await fetch(`${BASE}/api/todos`, {
		body: JSON.stringify({ title }),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	});
	expect(response.ok).toBe(true);
};

const itemsOf = (page: Page) => page.locator('#todos li').allTextContents();

const shows = (page: Page, title: string) =>
	page.waitForFunction(
		(expected) =>
			[...document.querySelectorAll('#todos li')].some(
				(item) => item.textContent === expected
			),
		title
	);

type Opened = { errors: string[]; page: Page };

const open = async (path: string) => {
	if (!browser) throw new Error('no browser');
	const context = await browser.newContext();
	const page = await context.newPage();
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	await page.goto(`${BASE}${path}`);
	// Listening: the live stream is open.
	await page.waitForLoadState('networkidle').catch(() => undefined);
	const opened: Opened = { errors, page };

	return opened;
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-live-pages-'));
	await linkNodeModules(root);
	await writeProject(root);
	server = Bun.spawn(
		['bun', CLI_ENTRY, 'start', 'server.ts', '--outdir', 'start-build'],
		{
			cwd: root,
			env: {
				...process.env,
				// Topics are signed only when the server has a secret.
				ABSOLUTE_SECRET: 'live-pages-test-secret-0123456789abcdef',
				FORCE_COLOR: '0',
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

describe('live pages', () => {
	test('a page carries its topics and loads the live script', async () => {
		const html = await fetch(`${BASE}/`).then((response) =>
			response.text()
		);
		const element =
			/<script type="application\/json" id="__absolute_live"[^>]*>([^<]*)<\/script>/.exec(
				html
			);
		expect(element).not.toBeNull();
		const subscription: unknown = JSON.parse(element?.[1] ?? '{}');
		expect(subscription).toMatchObject({
			topics: ['tag:todos', 'path:/']
		});
		expect(html).toMatch(/<script type="module"[^>]*absoluteLivePages/);
	});

	test('the stream refuses topics no page gave this browser', async () => {
		const forged = encodeURIComponent(
			JSON.stringify([{ sig: 'nope', topics: ['tag:user:1'] }])
		);
		const response = await fetch(`${BASE}/__absolute/updates?s=${forged}`);
		expect(response.status).toBe(403);
	});

	test('a change refreshes every open page that shows it, in each framework and two browsers', async () => {
		const pages = await Promise.all(
			['/', '/', '/svelte', '/vue', '/angular', '/plain'].map(open)
		);
		const [react] = pages;
		if (!react) throw new Error('no page');
		await react.page.locator('#draft').fill('kept while refreshing');

		await addTodo('second');
		const paths = [
			'/',
			'/ (second browser)',
			'/svelte',
			'/vue',
			'/angular',
			'/plain'
		];
		const results = await Promise.all(
			pages.map(({ page }, index) =>
				shows(page, 'second').then(
					() => undefined,
					async () =>
						`${paths[index]}: ${JSON.stringify(await itemsOf(page))}`
				)
			)
		);
		expect(results.filter(Boolean)).toEqual([]);

		for (const { page } of pages)
			expect(await itemsOf(page)).toEqual(['first', 'second']);
		// Refreshed in place: what was typed is still there.
		expect(await react.page.locator('#draft').inputValue()).toBe(
			'kept while refreshing'
		);
		for (const { errors } of pages) expect(errors).toEqual([]);
		await Promise.all(pages.map(({ page }) => page.context().close()));
	}, 120_000);

	test('a page that read another tag is left alone', async () => {
		const other = await open('/other');
		const before = await other.page.locator('#renders').textContent();
		await addTodo('third');
		await Bun.sleep(QUIET_MS);
		expect(await other.page.locator('#renders').textContent()).toBe(before);
		await other.page.context().close();
	}, 60_000);

	test("an Angular page's hydrate-never block is rendered again on the server", async () => {
		const { errors, page } = await open('/angular');
		const count = page.locator('#never-count');
		const before = await count.textContent();
		await addTodo('counted');
		await page.waitForFunction(
			(previous) =>
				document.querySelector('#never-count')?.textContent !==
				previous,
			before
		);
		expect(await count.textContent()).toMatch(/^\d+ todos$/);
		expect(await itemsOf(page)).toContain('counted');
		expect(errors).toEqual([]);
		await page.context().close();
	}, 60_000);

	test('revalidatePath refreshes the open pages at that path', async () => {
		const { page } = await open('/banner');
		const response = await fetch(`${BASE}/api/banner`, {
			body: JSON.stringify({ text: 'changed' }),
			headers: { 'content-type': 'application/json' },
			method: 'POST'
		});
		expect(response.ok).toBe(true);
		await page.waitForFunction(
			() => document.querySelector('#banner')?.textContent === 'changed'
		);
		await page.context().close();
	}, 60_000);

	test('tabs in one browser share one stream, and each refreshes', async () => {
		if (!browser) throw new Error('no browser');
		const context = await browser.newContext();
		const streams: string[] = [];
		context.on('request', (request) => {
			if (request.url().includes('/__absolute/updates'))
				streams.push(request.url());
		});
		const tabs = await Promise.all(
			['/plain', '/svelte', '/vue'].map(async (path) => {
				const page = await context.newPage();
				await page.goto(`${BASE}${path}`);

				return page;
			})
		);
		// The tabs announce what they show; the leader opens one stream
		// for all of them.
		await Bun.sleep(QUIET_MS);
		await addTodo('shared');
		await Promise.all(tabs.map((page) => shows(page, 'shared')));
		const last = streams[streams.length - 1] ?? '';
		const subscriptions: unknown = JSON.parse(
			new URL(last).searchParams.get('s') ?? '[]'
		);
		// One stream carries the three pages' topics.
		expect(Array.isArray(subscriptions) ? subscriptions.length : 0).toBe(3);
		await context.close();
	}, 60_000);

	test('a tab that was hidden refreshes when it is shown again', async () => {
		const { page } = await open('/plain');
		await page.evaluate(() => {
			Object.defineProperty(document, 'hidden', {
				configurable: true,
				get: () => true
			});
		});
		await addTodo('while hidden');
		await Bun.sleep(QUIET_MS);
		expect(await itemsOf(page)).not.toContain('while hidden');
		await page.evaluate(() => {
			Object.defineProperty(document, 'hidden', {
				configurable: true,
				get: () => false
			});
			document.dispatchEvent(new Event('visibilitychange'));
		});
		await shows(page, 'while hidden');
		await page.context().close();
	}, 60_000);
});
