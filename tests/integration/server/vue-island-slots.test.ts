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

/* Island slots from a Vue page (docs/ISLAND_SLOTS_PLAN.md, step 3): the
 * `<Island>`'s named slots (`<template #first>`) are rendered in the page's
 * own render, so what the page `provide`s reaches them, and moved into the
 * island as the page loads, as on a React page.
 *
 * The content injects a value the page provides and holds an island of its
 * own; a second slot is one the island renders only later. Under
 * secureHeaders(), on a page that hydrates and on one with `client: 'none'`
 * and a form action. Without JavaScript the content is still there, after
 * the island.
 *
 * Runs `absolute start`, or `absolute dev` with VUE_SLOTS_MODE=dev, against
 * this checkout's sources (a stand-in package in node_modules). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.VUE_SLOTS_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4683 : 4682;
const ISLAND_COUNT = 3;

const SHOWCASE = `<script setup lang="ts">
import { provide, ref } from 'vue';
import { Island } from '@absolutejs/absolute/vue';
import ThemeName from '../components/ThemeName.vue';
import ThemeText from '../components/ThemeText.vue';

defineProps<{ count: number; hydrates: boolean }>();
provide('theme', 'dark');
const clicks = ref(0);
</script>

<template>
	<main>
		<button v-if="hydrates" data-testid="page-counter" type="button" @click="clicks += 1">PAGE {{ clicks }}</button>
		<form action="/add" data-absolute-action method="post">
			<button data-testid="add" type="submit">add</button>
		</form>
		<Island component="Tabs" framework="svelte" :props="{}">
			<template #first>
				<article data-testid="article">
					<ThemeName />
					<p data-testid="count">COUNT {{ count }}</p>
					<Island component="Counter" framework="react" :props="{}" />
				</article>
			</template>
			<template #second>
				<p data-testid="second">SECOND <ThemeName /></p>
			</template>
		</Island>
		<Island component="NsTabs" framework="svelte" noscript-slots :props="{}">
			<template #first>
				<p data-testid="ns-first">NS_FIRST <ThemeText /></p>
			</template>
			<template #second>
				<p data-testid="ns-second">NS_SECOND</p>
			</template>
		</Island>
		<p data-testid="after">AFTER</p>
	</main>
</template>
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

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
		name: 'slot-context-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia, t } from 'elysia';
import { asset, networking, prepare, secureHeaders } from '@absolutejs/absolute';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';

const { absolutejs, manifest } = await prepare();
let count = 0;

export const server = new Elysia()
	.use(secureHeaders())
	.use(absolutejs)
	.get('/', () =>
		handleVuePageRequest({ indexPath: asset(manifest, 'VueShowcaseIndex'), pagePath: asset(manifest, 'VueShowcase'), props: { count, hydrates: true } })
	)
	.get('/plain', () =>
		handleVuePageRequest({ client: 'none', pagePath: asset(manifest, 'VueShowcase'), props: { count, hydrates: false } })
	)
	.post('/add', { form: t.Object({}) }, () => {
		count += 1;

		return { count };
	})
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/react/pages/Placeholder.tsx': `export const Placeholder = () => <p>placeholder</p>;
`,
	'src/frontend/svelte/pages/Placeholder.svelte': `<p>placeholder</p>
`,
	'src/frontend/vue/components/ThemeName.vue': `<script setup lang="ts">
import { inject } from 'vue';

const theme = inject('theme', 'none');
</script>

<template>
	<span data-testid="theme">THEME {{ theme }}</span>
</template>
`,
	'src/frontend/vue/components/ThemeText.vue': `<script setup lang="ts">
import { inject } from 'vue';

const theme = inject('theme', 'none');
</script>

<template>
	<span>{{ theme }}</span>
</template>
`,
	'src/frontend/vue/pages/VueShowcase.vue': SHOWCASE,
	'src/islands/bootstrap.ts': `import { createIslandManifestResolver, enhanceForms, startIslands } from '@absolutejs/absolute/client';

startIslands({ registry: {}, resolveComponent: createIslandManifestResolver() });
enhanceForms();
`,
	'src/islands/Counter.tsx': `import { useState } from 'react';

export const Counter = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="counter" onClick={() => setClicks(clicks + 1)} type="button">CLICKS {clicks}</button>;
};
`,
	'src/islands/NsTabs.svelte': `<script lang="ts">
	let active = $state(0);
</script>

<div>
	<button data-testid="ns-tab-0" onclick={() => (active = 0)} type="button">first</button>
	<button data-testid="ns-tab-1" onclick={() => (active = 1)} type="button">second</button>
	{#if active === 0}<absolute-slot name="first"></absolute-slot>{:else}<absolute-slot name="second"></absolute-slot>{/if}
</div>
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Counter } from './Counter';
import NsTabs from './NsTabs.svelte';
import Tabs from './Tabs.svelte';

export const islandRegistry = defineIslandRegistry({
	react: { Counter },
	svelte: { NsTabs, Tabs }
});
`,
	'src/islands/Tabs.svelte': `<script lang="ts">
	let active = $state(0);
</script>

<div>
	<button data-testid="tab-0" onclick={() => (active = 0)} type="button">first</button>
	<button data-testid="tab-1" onclick={() => (active = 1)} type="button">second</button>
	<absolute-slot hidden={active !== 0} name="first"></absolute-slot>
	{#if active === 1}
		<absolute-slot name="second"></absolute-slot>
	{/if}
</div>
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' }
	})
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const url = (path: string) => `http://localhost:${PORT}${path}`;

type PackageExport = string | { browser: string; import: string };

const browserAndServer = (name: string) => ({
	browser: `./src/${name}/browser.ts`,
	import: `./src/${name}/index.ts`
});

const SOURCE_EXPORTS: Record<string, PackageExport> = {
	'.': './src/index.ts',
	'./angular': browserAndServer('angular'),
	'./client': './src/client/index.ts',
	'./islands': browserAndServer('islands'),
	'./react': browserAndServer('react'),
	'./svelte': browserAndServer('svelte'),
	'./vue': browserAndServer('vue')
};

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	const pkg = join(target, '@absolutejs', 'absolute');
	await mkdir(pkg, { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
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
		// Where the dev server finds the HMR client in an installed
		// package (dev/buildHMRClient.ts); it ships as TypeScript.
		// Where the dev server finds the HMR client, and what Vue's dev
		// modules import beside it, in an installed package.
		mkdir(join(pkg, 'dist'), { recursive: true }).then(() =>
			Promise.all([
				symlink(join(repoRoot, 'src', 'dev'), join(pkg, 'dist', 'dev')),
				symlink(
					join(repoRoot, 'src', 'client'),
					join(pkg, 'dist', 'client')
				),
				// dist/client/hydrateRegions.ts imports ../core/hydrateRegion,
				// which the package ships beside it (scripts/build.ts).
				symlink(
					join(repoRoot, 'src', 'core'),
					join(pkg, 'dist', 'core')
				)
			])
		),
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
	if (attempt >= 480) throw new Error(`${MODE} server did not start`);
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
	root = await mkdtemp(join(tmpdir(), 'absolute-vue-slots-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	server = Bun.spawn(['bun', CLI_ENTRY, MODE, 'server.ts'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: MODE === 'dev' ? 'development' : 'production',
			PORT: String(PORT),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'inherit'
	});
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const textOf = async (page: Page, testId: string) =>
	(await page.getByTestId(testId).first().textContent()) ?? '';

/* Inside the Tabs island's own slot, not where it was emitted. */
const inTabsSlot = (page: Page, testId: string) =>
	page.evaluate(
		(id) =>
			document
				.querySelector(`[data-testid="${id}"]`)
				?.closest('[data-component="Tabs"] absolute-slot') !== null,
		testId
	);

const onPage = async (path: string, check: (page: Page) => Promise<void>) => {
	const messages: string[] = [];
	const session = await openPage(url(path), {
		consoleLog: (message) => messages.push(message)
	});
	try {
		const { page } = session;
		page.on('pageerror', (error) =>
			messages.push(`pageerror: ${error.message}`)
		);
		await page.waitForFunction(
			(expected) =>
				document.querySelectorAll(
					'[data-island="true"][data-hydrated="true"]'
				).length === expected,
			ISLAND_COUNT
		);
		await check(page);
		expect(
			messages.filter((message) =>
				/hydrat|mismatch|error|Refused to execute|Content Security Policy/i.test(
					message
				)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

describe(`Island slots from a Vue page (${MODE})`, () => {
	test('the server renders it with what the page provides, after the island, in order', async () => {
		const html = await (await fetch(url('/'))).text();
		const island = html.indexOf('data-component="Tabs"');
		const first = html.indexOf('data-absolute-slot-name="first"');
		const second = html.indexOf('data-absolute-slot-name="second"');

		expect(html).toContain('THEME dark');
		expect(island).toBeGreaterThan(-1);
		expect(first).toBeGreaterThan(island);
		expect(second).toBeGreaterThan(first);
	});

	['/', '/plain'].forEach((path) => {
		test(`${path}: the content is inside the island, injected value and nested island included`, async () => {
			await onPage(path, async (page) => {
				expect(await textOf(page, 'theme')).toBe('THEME dark');
				expect(await inTabsSlot(page, 'article')).toBe(true);
				expect(
					await page.evaluate(
						() =>
							document.querySelectorAll(
								'[data-absolute-slot-source]'
							).length
					)
				).toBe(0);

				await page.getByTestId('counter').click();
				await page.getByTestId('tab-1').click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="second"]') !==
						null
				);
				expect(await textOf(page, 'second')).toBe('SECOND THEME dark');
				await page.getByTestId('tab-0').click();
				expect(await textOf(page, 'counter')).toBe('CLICKS 1');
				if (path === '/') {
					await page.getByTestId('page-counter').click();
					await page.waitForFunction(
						() =>
							document.querySelector(
								'[data-testid="page-counter"]'
							)?.textContent === 'PAGE 1'
					);
				}
			});
		}, 60_000);
	});

	['/plain', '/'].forEach((path) => {
		test(`${path}: a form action refreshes the content in the island in place`, async () => {
			await onPage(path, async (page) => {
				const before = Number(
					(await textOf(page, 'count')).replace(/\D+/g, '')
				);
				await page.getByTestId('counter').click();
				await page.getByTestId('add').click();
				await page.waitForFunction(
					(expected) =>
						document.querySelector('[data-testid="count"]')
							?.textContent === `COUNT ${expected}`,
					before + 1
				);
				expect(await inTabsSlot(page, 'count')).toBe(true);
				expect(await textOf(page, 'counter')).toBe('CLICKS 1');
				expect(
					await page.evaluate(
						() =>
							document.querySelectorAll('[data-testid="article"]')
								.length
					)
				).toBe(1);
			});
		}, 60_000);
	});

	test('without JavaScript the content is there, after the island, in slot order', async () => {
		const session = await openPage(url('/plain'), {
			javaScriptEnabled: false
		});
		try {
			const { page } = session;
			const order = await page.evaluate(() => {
				const at = (selector: string) =>
					document.querySelector(selector);
				const precedes = (a: Element | null, b: Element | null) =>
					Boolean(
						a &&
						b &&
						a.compareDocumentPosition(b) &
							Node.DOCUMENT_POSITION_FOLLOWING
					);

				return {
					articleAfterIsland: precedes(
						at('[data-component="Tabs"]'),
						at('[data-testid="article"]')
					),
					secondAfterArticle: precedes(
						at('[data-testid="article"]'),
						at('[data-testid="second"]')
					)
				};
			});

			expect(await textOf(page, 'theme')).toBe('THEME dark');
			expect(order).toEqual({
				articleAfterIsland: true,
				secondAfterArticle: true
			});
			expect(await page.getByTestId('second').isVisible()).toBe(true);
		} finally {
			await session.close();
		}
	}, 60_000);
	/* `noscript-slots` on the second island: without JavaScript its content
	 * shows inside it from the `<noscript>` copy, rendered in the page's
	 * own tree, so what the page provides reaches it there too. */
	test('noscriptSlots: without JavaScript, the content shows in the island, with what the page provides', async () => {
		const session = await openPage(url('/plain'), {
			javaScriptEnabled: false
		});
		try {
			const { page } = session;
			const shown = page.locator('[data-testid="ns-first"]:visible');
			expect(await shown.count()).toBe(1);
			expect(await shown.textContent()).toBe('NS_FIRST dark');
			expect(
				await shown.evaluate(
					(element) =>
						element.parentElement?.tagName === 'ABSOLUTE-SLOT' &&
						element.closest('[data-absolute-slot-source]') ===
							null &&
						element.closest(
							'noscript[data-absolute-slot-noscript]'
						) !== null
				)
			).toBe(true);
			expect(
				await page.locator('[data-testid="ns-second"]:visible').count()
			).toBe(1);
		} finally {
			await session.close();
		}
	}, 60_000);

	['/', '/plain'].forEach((path) => {
		test(`${path}: noscriptSlots: with JavaScript, the copy is removed`, async () => {
			await onPage(path, async (page) => {
				expect(
					await page.evaluate(
						() => document.querySelectorAll('noscript').length
					)
				).toBe(0);
				expect(
					await page.evaluate(
						() =>
							document.querySelectorAll(
								'[data-testid="ns-first"]'
							).length
					)
				).toBe(1);
				expect(await textOf(page, 'ns-first')).toBe('NS_FIRST dark');
			});
		}, 60_000);
	});
});
