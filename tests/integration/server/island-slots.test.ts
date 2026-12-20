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

/* Islands that take server-rendered children (docs/ISLAND_SLOTS_PLAN.md).
 *
 * A React page holds tabs in each island framework. Each tab's content is
 * rendered on the server by the page and passed in `slots`; the island
 * places it in its `<absolute-slot>` elements without receiving it as a
 * prop or hydrating it. The page itself hydrates (it has a counter of its
 * own), so slots have to live alongside a page that does.
 *
 *   - Svelte: one slot shown and hidden with `hidden`, one rendered only
 *     while its tab is chosen, and a React island nested in the first.
 *   - React, Vue, Angular: two slots swapped by a conditional. Angular
 *     islands are not hydrated but mounted afresh, so this is the case
 *     where the island's markup is replaced outright.
 *
 * Runs `absolute start`, or `absolute dev` with ISLAND_SLOTS_MODE=dev. The
 * framework is this checkout's sources: a stand-in package in the
 * fixture's node_modules points the package's exports, with their
 * browser and server entries, into src/. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.ISLAND_SLOTS_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4673 : 4672;
const ISLAND_COUNT = 5;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react',
	svelteDirectory: './src/frontend/svelte',
	vueDirectory: './src/frontend/vue'
});
`,
	'package.json': JSON.stringify({
		name: 'island-slots-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { Showcase } from './src/frontend/react/pages/Showcase';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({ index: asset(manifest, 'ShowcaseIndex'), Page: Showcase, props: {} })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/placeholder.ts': `import { Component } from '@angular/core';

@Component({ selector: 'placeholder-page', standalone: true, template: '<p>placeholder</p>' })
export class PlaceholderPage {}
`,
	'src/frontend/react/pages/Showcase.tsx': `import { useState } from 'react';
import { Island } from '@absolutejs/absolute/react';

const Article = () => (
	<article data-testid="article">
		<h2>ARTICLE_TITLE</h2>
		<p>A long server-rendered article.</p>
		<Island component="Like" framework="react" props={{ start: 5 }} />
	</article>
);

const two = (prefix: string) => ({
	first: <p data-testid={prefix + '-first'}>{prefix.toUpperCase() + '_FIRST'}</p>,
	second: <p data-testid={prefix + '-second'}>{prefix.toUpperCase() + '_SECOND'}</p>
});

export const Showcase = () => {
	const [clicks, setClicks] = useState(0);

	return (
		<html lang="en">
			<head>
				<meta charSet="utf-8" />
				<title>Island slots</title>
			</head>
			<body>
				<button data-testid="page-counter" onClick={() => setClicks(clicks + 1)} type="button">PAGE {clicks}</button>
				<Island
					component="Tabs"
					framework="svelte"
					props={{ labels: ['Article', 'Table'] }}
					slots={{
						first: <Article />,
						second: (
							<div>
								<table data-testid="table"><tbody><tr><td>TABLE_ROW</td></tr></tbody></table>
								<Island component="Later" framework="react" props={{}} />
							</div>
						)
					}}
				/>
				<Island component="ReactTabs" framework="react" noscriptSlots props={{}} slots={two('r')} />
				<Island component="VueTabs" framework="vue" props={{}} slots={two('v')} />
				<Island component="AngularTabs" framework="angular" props={{}} slots={two('a')} />
			</body>
		</html>
	);
};
`,
	'src/frontend/svelte/pages/Placeholder.svelte': `<p>placeholder</p>
`,
	'src/frontend/vue/pages/Placeholder.vue': `<template><p>placeholder</p></template>
`,
	'src/islands/AngularTabs.ts': `import { Component, signal } from '@angular/core';
import { IslandSlotComponent } from '@absolutejs/absolute/angular/components';

@Component({
	imports: [IslandSlotComponent],
	selector: 'angular-tabs',
	standalone: true,
	template: \`
		<div>
			<button data-testid="a-tab-0" type="button" (click)="active.set(0)">first</button>
			<button data-testid="a-tab-1" type="button" (click)="active.set(1)">second</button>
			@if (active() === 0) {
				<absolute-slot name="first"></absolute-slot>
			} @else {
				<absolute-slot name="second"></absolute-slot>
			}
		</div>
	\`
})
export class AngularTabs {
	active = signal(0);
}
`,
	'src/islands/Later.tsx': `import { useState } from 'react';

export const Later = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="later" onClick={() => setClicks(clicks + 1)} type="button">LATER {clicks}</button>;
};
`,
	'src/islands/Like.tsx': `import { useState } from 'react';

export const Like = ({ start }: { start: number }) => {
	const [likes, setLikes] = useState(start);

	return <button data-testid="like" onClick={() => setLikes(likes + 1)} type="button">LIKES {likes}</button>;
};
`,
	'src/islands/ReactTabs.tsx': `import { IslandSlot } from '@absolutejs/absolute/react';
import { useState } from 'react';

export const ReactTabs = () => {
	const [active, setActive] = useState(0);

	return (
		<div>
			<button data-testid="r-tab-0" onClick={() => setActive(0)} type="button">first</button>
			<button data-testid="r-tab-1" onClick={() => setActive(1)} type="button">second</button>
			{active === 0 ? <IslandSlot name="first" /> : <IslandSlot name="second" />}
		</div>
	);
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { AngularTabs } from './AngularTabs';
import { Later } from './Later';
import { Like } from './Like';
import { ReactTabs } from './ReactTabs';
import Tabs from './Tabs.svelte';
import VueTabs from './VueTabs.vue';

export const islandRegistry = defineIslandRegistry({
	angular: { AngularTabs },
	react: { Later, Like, ReactTabs },
	svelte: { Tabs },
	vue: { VueTabs }
});
`,
	'src/islands/Tabs.svelte': `<script lang="ts">
	import IslandSlot from '@absolutejs/absolute/svelte/IslandSlot.svelte';

	let { labels }: { labels: string[] } = $props();
	let active = $state(0);
</script>

<div class="tabs">
	<button data-testid="tab-0" onclick={() => (active = 0)} type="button">{labels[0]}</button>
	<button data-testid="tab-1" onclick={() => (active = 1)} type="button">{labels[1]}</button>
	<span data-testid="active">{active}</span>
	<IslandSlot hidden={active !== 0} name="first" />
	{#if active === 1}
		<IslandSlot name="second" />
	{/if}
</div>
`,
	'src/islands/VueTabs.vue': `<script setup lang="ts">
import { IslandSlot } from '@absolutejs/absolute/vue';
import { ref } from 'vue';

const active = ref(0);
</script>

<template>
	<div>
		<button data-testid="v-tab-0" type="button" @click="active = 0">first</button>
		<button data-testid="v-tab-1" type="button" @click="active = 1">second</button>
		<IslandSlot v-if="active === 0" name="first" />
		<IslandSlot v-else name="second" />
	</div>
</template>
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			experimentalDecorators: true,
			jsx: 'react-jsx'
		}
	})
};

/* The package's exports, pointed into this checkout's src/ with the same
 * browser and server split as the published package. */
type PackageExport = string | { browser: string; import: string };

const browserAndServer = (name: string) => ({
	browser: `./src/${name}/browser.ts`,
	import: `./src/${name}/index.ts`
});

const SOURCE_EXPORTS: Record<string, PackageExport> = {
	'.': './src/index.ts',
	'./angular': browserAndServer('angular'),
	'./angular/components': './src/angular/components/index.ts',
	'./client': './src/client/index.ts',
	'./islands': browserAndServer('islands'),
	'./react': browserAndServer('react'),
	'./svelte': browserAndServer('svelte'),
	'./svelte/IslandSlot.svelte': './src/svelte/components/IslandSlot.svelte',
	'./vue': browserAndServer('vue')
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const url = (path: string) => `http://localhost:${PORT}${path}`;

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
	root = await mkdtemp(join(tmpdir(), 'absolute-island-slots-'));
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
	(await page.getByTestId(testId).textContent()) ?? '';

const waitForIslands = (page: Page) =>
	page.waitForFunction(
		(expected) =>
			document.querySelectorAll(
				'[data-island="true"][data-hydrated="true"]'
			).length >= expected,
		ISLAND_COUNT
	);

/* Opens the page with its console and uncaught errors collected, waits
 * for every island, runs `check`, then asserts nothing was reported. */
const onHydratedPage = async (check: (page: Page) => Promise<void>) => {
	const messages: string[] = [];
	const session = await openPage(url('/'), {
		consoleLog: (message) => messages.push(message)
	});
	try {
		const { page } = session;
		page.on('pageerror', (error) =>
			messages.push(`pageerror: ${error.message}`)
		);
		await waitForIslands(page);
		await check(page);
		expect(
			messages.filter((message) =>
				/hydrat|mismatch|error|not a known element|resolve component/i.test(
					message
				)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

/* Switches a conditional pair of slots and back, checking each shows its
 * own content only. */
const swapsSlots = async (page: Page, prefix: string) => {
	expect(await textOf(page, `${prefix}-first`)).toBe(
		`${prefix.toUpperCase()}_FIRST`
	);
	await page.getByTestId(`${prefix}-tab-1`).click();
	await page.waitForFunction(
		(testId) =>
			document.querySelector(`[data-testid="${testId}"]`) !== null,
		`${prefix}-second`
	);
	expect(await page.getByTestId(`${prefix}-first`).count()).toBe(0);
	await page.getByTestId(`${prefix}-tab-0`).click();
	await page.waitForFunction(
		(testId) =>
			document.querySelector(`[data-testid="${testId}"]`) !== null,
		`${prefix}-first`
	);
	expect(await page.getByTestId(`${prefix}-second`).count()).toBe(0);
	expect(await textOf(page, `${prefix}-first`)).toBe(
		`${prefix.toUpperCase()}_FIRST`
	);
};

describe(`server-rendered children in islands (${MODE})`, () => {
	test('are in the page, and in no island’s props', async () => {
		const html = await (await fetch(url('/'))).text();
		const islandOpeningTags = [
			...html.matchAll(/<div[^>]*data-island="true"[^>]*>/g)
		].map((match) => match[0]);

		expect(html).toContain('ARTICLE_TITLE');
		expect(html).toContain('A_FIRST');
		expect(islandOpeningTags.length).toBeGreaterThanOrEqual(ISLAND_COUNT);
		for (const tag of islandOpeningTags) {
			expect(tag).not.toContain('ARTICLE_TITLE');
			expect(tag).not.toContain('_FIRST');
		}
	});

	/* `noscriptSlots` on the React tabs: without JavaScript the island
	 * shows its content in place, from the `<noscript>` copy, and the
	 * normal island is hidden; with JavaScript the copy is gone. */
	test('noscriptSlots: without JavaScript, the content shows in the island', async () => {
		const session = await openPage(url('/'), { javaScriptEnabled: false });
		try {
			const { page } = session;
			const shown = page.locator('[data-testid="r-first"]:visible');
			expect(await shown.count()).toBe(1);
			expect(
				await shown.evaluate(
					(element) =>
						element.parentElement?.tagName === 'ABSOLUTE-SLOT' &&
						element.parentElement.getAttribute('name') ===
							'first' &&
						element.closest('[data-absolute-slot-source]') ===
							null &&
						element.closest(
							'noscript[data-absolute-slot-noscript]'
						) !== null
				)
			).toBe(true);
			// The slot the island does not render follows it, still readable.
			expect(
				await page.locator('[data-testid="r-second"]:visible').count()
			).toBe(1);
			// The islands without the option are as they were: content after them.
			expect(
				await page.locator('[data-testid="v-first"]:visible').count()
			).toBe(1);
			expect(
				await page
					.locator('[data-testid="v-first"]:visible')
					.evaluate(
						(element) =>
							element.closest('[data-absolute-slot-source]') !==
							null
					)
			).toBe(true);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('noscriptSlots: with JavaScript, the copy is removed and the island works', async () => {
		await onHydratedPage(async (page) => {
			expect(
				await page.evaluate(
					() => document.querySelectorAll('noscript').length
				)
			).toBe(0);
			expect(
				await page.evaluate(
					() =>
						document.querySelectorAll('[data-testid="r-first"]')
							.length
				)
			).toBe(1);
			await swapsSlots(page, 'r');
		});
	}, 60_000);

	test('Svelte: kept through a `hidden` switch and a conditional one, with a nested island’s state', async () => {
		await onHydratedPage(async (page) => {
			expect(await page.getByTestId('article').isVisible()).toBe(true);
			expect(await page.getByTestId('table').count()).toBe(0);

			await page.getByTestId('like').click();
			expect(await textOf(page, 'like')).toBe('LIKES 6');

			await page.getByTestId('tab-1').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="active"]')
						?.textContent === '1'
			);
			expect(await page.getByTestId('table').isVisible()).toBe(true);
			expect(await page.getByTestId('article').isVisible()).toBe(false);

			await page.getByTestId('tab-0').click();
			await page.getByTestId('tab-1').click();
			await page.getByTestId('tab-0').click();
			expect(await page.getByTestId('article').isVisible()).toBe(true);
			expect(await page.getByTestId('table').count()).toBe(0);
			expect(await textOf(page, 'like')).toBe('LIKES 6');
		});
	}, 60_000);

	/* The second tab's content waits, hidden inside the Tabs island, until
	 * the tab is first shown; the island inside it has to work once it is,
	 * and keep its state through later switches. */
	test('an island in a slot rendered later works once it is shown', async () => {
		await onHydratedPage(async (page) => {
			await page.getByTestId('tab-1').click();
			await page.waitForFunction(
				() => document.querySelector('[data-testid="later"]') !== null
			);
			await page.getByTestId('later').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="later"]')
						?.textContent === 'LATER 1'
			);
			await page.getByTestId('tab-0').click();
			await page.getByTestId('tab-1').click();
			expect(await textOf(page, 'later')).toBe('LATER 1');
			expect(
				await page.evaluate(
					() =>
						document.querySelectorAll('[data-testid="later"]')
							.length
				)
			).toBe(1);
		});
	}, 60_000);

	test('React: swapped by a conditional', async () => {
		await onHydratedPage((page) => swapsSlots(page, 'r'));
	}, 60_000);

	test('Vue: swapped by a conditional', async () => {
		await onHydratedPage((page) => swapsSlots(page, 'v'));
	}, 60_000);

	test('Angular: swapped by a conditional, in markup Angular replaced', async () => {
		await onHydratedPage((page) => swapsSlots(page, 'a'));
	}, 60_000);

	test('the page around them still hydrates', async () => {
		await onHydratedPage(async (page) => {
			await page.getByTestId('page-counter').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="page-counter"]')
						?.textContent === 'PAGE 1'
			);
			expect(await textOf(page, 'article')).toContain('ARTICLE_TITLE');
		});
	}, 60_000);
});
