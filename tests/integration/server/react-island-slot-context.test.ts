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

/* Slot content a React page gives an island is rendered in the page's own
 * tree, so it sees the context providers above the `<Island>`, and moved
 * into the island as the page loads (core/islandSlotSources.ts).
 *
 * The content reads a context, holds a Suspense boundary that resolves
 * after the shell has streamed, and holds an island of its own; a second
 * slot is one the island renders only later. Under secureHeaders(), on a
 * page that hydrates and on one with `client: 'none'` and a form action.
 * Without JavaScript the content is still there, after the island.
 *
 * Runs `absolute start`, or `absolute dev` with SLOT_CONTEXT_MODE=dev,
 * against this checkout's sources (a stand-in package in node_modules). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.SLOT_CONTEXT_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4681 : 4680;
const ISLAND_COUNT = 2;

const SHOWCASE = `import { createContext, Suspense, useContext, useState } from 'react';
import { Island } from '@absolutejs/absolute/react';

const Theme = createContext('none');

const ThemeName = () => <span data-testid="theme">THEME {useContext(Theme)}</span>;

const Slow = async () => {
	await new Promise((done) => setTimeout(done, 400));

	return <p data-testid="slow">SLOW_DONE</p>;
};

const PageCounter = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="page-counter" onClick={() => setClicks(clicks + 1)} type="button">PAGE {clicks}</button>;
};

export const Showcase = ({ count, hydrates }: { count: number; hydrates: boolean }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Slot context</title>
		</head>
		<body>
			{hydrates ? <PageCounter /> : null}
			<form action="/add" data-absolute-action method="post">
				<button data-testid="add" type="submit">add</button>
			</form>
			<Theme.Provider value="dark">
				<Island
					component="Tabs"
					framework="svelte"
					props={{}}
					slots={{
						first: (
							<article data-testid="article">
								<ThemeName />
								<p data-testid="count">COUNT {count}</p>
								<Suspense fallback={<p data-testid="slow-fallback">WAITING</p>}>
									<Slow />
								</Suspense>
								<Island component="Counter" framework="react" props={{}} />
							</article>
						),
						second: (
							<p data-testid="second">
								SECOND <ThemeName />
							</p>
						)
					}}
				/>
			</Theme.Provider>
			<p data-testid="after">AFTER</p>
		</body>
	</html>
);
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
	svelteDirectory: './src/frontend/svelte'
});
`,
	'package.json': JSON.stringify({
		name: 'slot-context-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia, t } from 'elysia';
import { asset, networking, prepare, secureHeaders } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { Showcase } from './src/frontend/react/pages/Showcase';

const { absolutejs, manifest } = await prepare();
let count = 0;

export const server = new Elysia()
	.use(secureHeaders())
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({ index: asset(manifest, 'ShowcaseIndex'), Page: Showcase, props: { count, hydrates: true } })
	)
	.get('/plain', () =>
		handleReactPageRequest({ client: 'none', Page: Showcase, props: { count, hydrates: false } })
	)
	.post('/add', { form: t.Object({}) }, () => {
		count += 1;

		return { count };
	})
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/react/pages/Showcase.tsx': SHOWCASE,
	'src/frontend/svelte/pages/Placeholder.svelte': `<p>placeholder</p>
`,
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
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Counter } from './Counter';
import Tabs from './Tabs.svelte';

export const islandRegistry = defineIslandRegistry({
	react: { Counter },
	svelte: { Tabs }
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
		mkdir(join(pkg, 'dist'), { recursive: true }).then(() =>
			symlink(join(repoRoot, 'src', 'dev'), join(pkg, 'dist', 'dev'))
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
	root = await mkdtemp(join(tmpdir(), 'absolute-slot-context-'));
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

describe(`React slot content in the page's tree (${MODE})`, () => {
	test('the server renders it with the page’s context, after the island, in order', async () => {
		const html = await (await fetch(url('/'))).text();
		const island = html.indexOf('data-component="Tabs"');
		const first = html.indexOf('data-absolute-slot-name="first"');
		const second = html.indexOf('data-absolute-slot-name="second"');

		expect(html).toContain('THEME <!-- -->dark');
		expect(island).toBeGreaterThan(-1);
		expect(first).toBeGreaterThan(island);
		expect(second).toBeGreaterThan(first);
	});

	['/', '/plain'].forEach((path) => {
		test(`${path}: the content is inside the island, context, late Suspense and nested island included`, async () => {
			await onPage(path, async (page) => {
				expect(await textOf(page, 'theme')).toBe('THEME dark');
				expect(await inTabsSlot(page, 'article')).toBe(true);
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="slow"]') !== null
				);
				expect(await inTabsSlot(page, 'slow')).toBe(true);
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
});
