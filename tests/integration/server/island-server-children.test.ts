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
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';

/* Prototype: islands that take server-rendered children, on a React page
 * that does not hydrate (`client: 'none'`).
 *
 * A Svelte tabs island holds two tabs of server-rendered content: the
 * first shown and hidden with `hidden`, the second rendered only while its
 * tab is chosen. The first tab's content has a React island of its own. A
 * React tabs island holds two more, swapped by a conditional. The page and
 * the tab content ship no JavaScript; only the islands hydrate. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const fromSource = (path: string) =>
	join(repoRoot, 'src', path).replace(/\\/g, '/');
const PORT = 4671;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '${fromSource('index.ts')}';

export default defineConfig({
	buildDirectory: './build',
	islands: {
		bootstrap: './src/islands/bootstrap.ts',
		registry: './src/islands/registry.ts'
	},
	reactDirectory: './src/frontend/react',
	svelteDirectory: './src/frontend/svelte',
	vueDirectory: './src/frontend/vue'
});
`,
	'package.json': JSON.stringify({
		name: 'island-children-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia, t } from 'elysia';
import { asset, networking, prepare } from '${fromSource('index.ts')}';
import { handleReactPageRequest } from '${fromSource('react/index.ts')}';
import { Showcase } from './src/frontend/react/pages/Showcase';

const { absolutejs, manifest } = await prepare();
let count = 0;

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({ client: 'none', index: asset(manifest, 'ShowcaseIndex'), Page: Showcase, props: { count } })
	)
	.post('/add', { form: t.Object({ by: t.String() }) }, ({ body }) => {
		count += Number(body.by);

		return { count };
	})
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/react/pages/Showcase.tsx': `import { Island } from '@absolutejs/absolute/react';

const Article = ({ count }: { count: number }) => (
	<article data-testid="article">
		<h2>ARTICLE_TITLE</h2>
		<p data-testid="article-count">ARTICLE_COUNT {count}</p>
		<Island component="Like" framework="react" props={{ start: 5 }} />
	</article>
);

const Table = ({ count }: { count: number }) => (
	<table data-testid="table"><tbody><tr><td data-testid="table-count">TABLE_COUNT {count}</td></tr></tbody></table>
);

export const Showcase = ({ count }: { count: number }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Showcase</title>
		</head>
		<body>
			<h1>SHOWCASE</h1>
			<p data-testid="count">COUNT {count}</p>
			<form action="/add" data-absolute-action method="post">
				<input defaultValue="2" name="by" />
				<button data-testid="add" type="submit">add</button>
			</form>
			<Island
				component="Tabs"
				framework="svelte"
				props={{ labels: ['Article', 'Table'] }}
				slots={{ first: <Article count={count} />, second: <Table count={count} /> }}
			/>
			<Island
				component="ReactTabs"
				framework="react"
				props={{}}
				slots={{
					first: <p data-testid="r-first">R_FIRST</p>,
					second: <p data-testid="r-second">R_SECOND</p>
				}}
			/>
			<Island
				component="VueTabs"
				framework="vue"
				props={{}}
				slots={{
					first: <p data-testid="v-first">V_FIRST</p>,
					second: <p data-testid="v-second">V_SECOND</p>
				}}
			/>
		</body>
	</html>
);
`,
	'src/frontend/svelte/Placeholder.svelte': `<p>placeholder</p>
`,
	'src/islands/Like.tsx': `import { useState } from 'react';

export const Like = ({ start }: { start: number }) => {
	const [likes, setLikes] = useState(start);

	return <button data-testid="like" onClick={() => setLikes(likes + 1)} type="button">LIKES {likes}</button>;
};
`,
	'src/islands/ReactTabs.tsx': `import { useState } from 'react';

export const ReactTabs = () => {
	const [active, setActive] = useState(0);

	return (
		<div>
			<button data-testid="r-tab-0" onClick={() => setActive(0)} type="button">first</button>
			<button data-testid="r-tab-1" onClick={() => setActive(1)} type="button">second</button>
			{active === 0 ? <absolute-slot key="first" name="first" /> : <absolute-slot key="second" name="second" />}
		</div>
	);
};
`,
	'src/islands/Tabs.svelte': `<script lang="ts">
	let { labels }: { labels: string[] } = $props();
	let active = $state(0);
</script>

<div class="tabs">
	<button data-testid="tab-0" onclick={() => (active = 0)} type="button">{labels[0]}</button>
	<button data-testid="tab-1" onclick={() => (active = 1)} type="button">{labels[1]}</button>
	<span data-testid="active">{active}</span>
	<absolute-slot hidden={active !== 0} name="first"></absolute-slot>
	{#if active === 1}
		<absolute-slot name="second"></absolute-slot>
	{/if}
</div>
`,
	'src/frontend/vue/pages/Placeholder.vue': `<template><p>placeholder</p></template>
`,
	'src/islands/VueTabs.vue': `<script setup lang="ts">
import { ref } from 'vue';

const active = ref(0);
</script>

<template>
	<div>
		<button data-testid="v-tab-0" type="button" @click="active = 0">first</button>
		<button data-testid="v-tab-1" type="button" @click="active = 1">second</button>
		<span data-testid="v-active">{{ active }}</span>
		<absolute-slot v-if="active === 0" name="first"></absolute-slot>
		<absolute-slot v-else name="second"></absolute-slot>
	</div>
</template>
`,
	'src/islands/bootstrap.ts': `import { createIslandManifestResolver, enhanceForms, startIslands } from '@absolutejs/absolute/client';

startIslands({ registry: {}, resolveComponent: createIslandManifestResolver() });
enhanceForms();
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Like } from './Like';
import { ReactTabs } from './ReactTabs';
import Tabs from './Tabs.svelte';
import VueTabs from './VueTabs.vue';

export const islandRegistry = defineIslandRegistry({
	react: { Like, ReactTabs },
	svelte: { Tabs },
	vue: { VueTabs }
});
`,
	'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } })
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const url = (path: string) => `http://localhost:${PORT}${path}`;

/* The package, as this checkout's sources: its exports, with the browser
 * and server entries split as the published package splits them, point
 * into src/. */
const SOURCE_EXPORTS = {
	'.': './src/index.ts',
	'./client': './src/client/index.ts',
	'./islands': {
		browser: './src/islands/browser.ts',
		import: './src/islands/index.ts'
	},
	'./react': {
		browser: './src/react/browser.ts',
		import: './src/react/index.ts'
	},
	'./svelte': {
		browser: './src/svelte/browser.ts',
		import: './src/svelte/index.ts'
	},
	'./vue': { browser: './src/vue/browser.ts', import: './src/vue/index.ts' }
};

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs', 'absolute'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	const pkg = join(target, '@absolutejs', 'absolute');
	await Promise.all([
		...entries
			.filter((name) => name !== '.bin' && name !== '@absolutejs')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(join(repoRoot, 'src'), join(pkg, 'src')),
		symlink(join(repoRoot, 'types'), join(pkg, 'types')),
		writeFile(
			join(pkg, 'package.json'),
			JSON.stringify({
				exports: SOURCE_EXPORTS,
				name: '@absolutejs/absolute',
				type: 'module'
			})
		)
	]);
};

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error('server did not start');
	const up = await fetch(url('/ready'))
		.then(async (response) => {
			await response.body?.cancel();

			return response.ok;
		})
		.catch(() => false);
	if (up) return;
	await Bun.sleep(250);
	await waitForServer(attempt + 1);
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolute-island-children-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	server = Bun.spawn(
		[
			'bun',
			CLI_ENTRY,
			process.env.ISLAND_CHILDREN_MODE ?? 'start',
			'server.ts'
		],
		{
			cwd: root,
			env: {
				...process.env,
				FORCE_COLOR: '0',
				NODE_ENV:
					process.env.ISLAND_CHILDREN_MODE === 'dev'
						? 'development'
						: 'production',
				PORT: String(PORT),
				TELEMETRY_OFF: '1'
			},
			stderr: 'inherit',
			stdout: 'inherit'
		}
	);
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const textOf = async (page: Page, testId: string) =>
	(await page.getByTestId(testId).textContent()) ?? '';

const waitForIslands = (page: Page, count: number) =>
	page.waitForFunction(
		(expected) =>
			document.querySelectorAll(
				'[data-island="true"][data-hydrated="true"]'
			).length === expected,
		count
	);

describe('server-rendered children in islands (prototype)', () => {
	test('the page ships no page JavaScript, and the children are not props', async () => {
		const html = await (await fetch(url('/'))).text();
		const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(
			(match) => match[1]
		);
		const tabs =
			html.match(/<div[^>]*data-component="Tabs"[^>]*>/)?.[0] ?? '';

		console.log('scripts:', scripts);
		expect(scripts.some((src) => /Showcase/.test(src ?? ''))).toBe(false);
		expect(html).not.toContain('__INITIAL_PROPS__');
		expect(html).toContain('ARTICLE_TITLE');
		expect(tabs).toContain('data-props');
		expect(tabs).not.toContain('ARTICLE_TITLE');
	});

	test('the Svelte tabs hydrate around their content, and keep it through both kinds of switch', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await waitForIslands(page, 4);

			expect(await page.getByTestId('article').isVisible()).toBe(true);
			expect(await page.getByTestId('table').count()).toBe(0);

			// The nested island hydrated on its own, inside the content.
			await page.getByTestId('like').click();
			expect(await textOf(page, 'like')).toBe('LIKES 6');

			// Second tab: rendered by a conditional, filled from its template.
			await page.getByTestId('tab-1').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="active"]')
						?.textContent === '1'
			);
			expect(await page.getByTestId('table').isVisible()).toBe(true);
			expect(await page.getByTestId('article').isVisible()).toBe(false);

			// Back: the first tab's content is the same nodes, state and all.
			await page.getByTestId('tab-0').click();
			await page.getByTestId('tab-1').click();
			await page.getByTestId('tab-0').click();
			expect(await page.getByTestId('article').isVisible()).toBe(true);
			expect(await page.getByTestId('table').count()).toBe(0);
			expect(await textOf(page, 'like')).toBe('LIKES 6');
			await page.getByTestId('tab-1').click();
			expect(await textOf(page, 'table-count')).toMatch(
				/^TABLE_COUNT \d+$/
			);

			console.log('console:', messages);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('the React tabs swap their content by a conditional', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await waitForIslands(page, 4);

			expect(await textOf(page, 'r-first')).toBe('R_FIRST');
			await page.getByTestId('r-tab-1').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="r-second"]') !== null
			);
			expect(await page.getByTestId('r-first').count()).toBe(0);
			await page.getByTestId('r-tab-0').click();
			expect(await textOf(page, 'r-first')).toBe('R_FIRST');

			console.log('console:', messages);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('the Vue tabs swap their content by a conditional', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await waitForIslands(page, 4);

			expect(await textOf(page, 'v-first')).toBe('V_FIRST');
			await page.getByTestId('v-tab-1').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="v-second"]') !== null
			);
			expect(await page.getByTestId('v-first').count()).toBe(0);
			await page.getByTestId('v-tab-0').click();
			await page.waitForFunction(
				() => document.querySelector('[data-testid="v-first"]') !== null
			);
			expect(await textOf(page, 'v-first')).toBe('V_FIRST');

			console.log('console:', messages);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|resolve component/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});

const countIn = async (page: Page, testId: string) =>
	Number((await textOf(page, testId)).replace(/\D+/g, ''));

describe('a form action refreshes server content inside islands (prototype)', () => {
	test('the page and both tabs show the new data; the islands keep their state', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await waitForIslands(page, 4);
			const before = await countIn(page, 'count');
			let loads = 0;
			page.on('load', () => {
				loads += 1;
			});

			// Island state that a refresh must not touch.
			await page.getByTestId('like').click();
			expect(await textOf(page, 'like')).toBe('LIKES 6');

			// With the first tab on screen and the second held.
			await page.getByTestId('add').click();
			await page.waitForFunction(
				(expected) =>
					document.querySelector('[data-testid="count"]')
						?.textContent === `COUNT ${expected}`,
				before + 2
			);
			expect(await countIn(page, 'article-count')).toBe(before + 2);
			expect(await textOf(page, 'like')).toBe('LIKES 6');
			expect(await textOf(page, 'active')).toBe('0');

			// The held tab was refreshed where it was kept.
			await page.getByTestId('tab-1').click();
			expect(await countIn(page, 'table-count')).toBe(before + 2);

			// With the second tab on screen and the first held.
			await page.getByTestId('add').click();
			await page.waitForFunction(
				(expected) =>
					document.querySelector('[data-testid="table-count"]')
						?.textContent === `TABLE_COUNT ${expected}`,
				before + 4
			);
			expect(await textOf(page, 'active')).toBe('1');
			await page.getByTestId('tab-0').click();
			expect(await countIn(page, 'article-count')).toBe(before + 4);
			expect(await textOf(page, 'like')).toBe('LIKES 6');

			expect(loads).toBe(0);
			console.log('console:', messages);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('without JavaScript, the same form posts and the page comes back with the new data', async () => {
		const session = await openPage(url('/'), { javaScriptEnabled: false });
		try {
			const { page } = session;
			const before = await countIn(page, 'count');
			await Promise.all([
				page.waitForEvent('load'),
				page.getByTestId('add').click()
			]);
			expect(await countIn(page, 'count')).toBe(before + 2);
			expect(await countIn(page, 'article-count')).toBe(before + 2);
		} finally {
			await session.close();
		}
	}, 60_000);
});
