import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';

/* Pages that do not hydrate: `client: 'none'` on React, Svelte and
 * Angular pages (docs/ISLAND_SLOTS_PLAN.md, step 2).
 *
 * Each page renders on the server, ships no page JavaScript and holds an
 * island that does hydrate. The React page also holds Svelte tabs whose
 * content comes from the page (slots), and a form action: after it, the
 * page refreshes in place and the new data reaches the page, the tab on
 * screen and the tab held, while the islands keep their state. In dev each
 * page gets the HMR client, and an edit to it reloads it.
 *
 * Runs `absolute start`, or `absolute dev` with SERVER_ONLY_PAGES_MODE=dev,
 * against this checkout's sources (a stand-in package in node_modules). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.SERVER_ONLY_PAGES_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4675 : 4674;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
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
		name: 'server-only-pages-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia, t } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { ReactPlain } from './src/frontend/react/pages/ReactPlain';

const { absolutejs, manifest } = await prepare();
let count = 0;

export const server = new Elysia()
	.use(absolutejs)
	.get('/react', () =>
		handleReactPageRequest({
			client: 'none',
			Page: ReactPlain,
			// A Date: props are not sent to the browser, so they need not
			// serialize.
			props: { count, renderedAt: new Date(Date.UTC(2031, 0, 2)) }
		})
	)
	.get('/svelte', () =>
		handleSveltePageRequest({ client: 'none', pagePath: asset(manifest, 'SveltePlain'), props: { count } })
	)
	.get('/angular', ({ request }) =>
		handleAngularPageRequest({ client: 'none', pagePath: asset(manifest, 'NgPlain'), request })
	)
	.post('/add', { form: t.Object({ by: t.String() }) }, ({ body }) => {
		count += Number(body.by);

		return { count };
	})
	.get('/manifest-keys', () => Object.keys(manifest))
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/ng-plain.ts': `import { Component, CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';

// The server lowers <absolute-island> in Angular's output, so the page
// needs only the element.
@Component({
	schemas: [CUSTOM_ELEMENTS_SCHEMA],
	selector: 'ng-plain',
	standalone: true,
	template: \`
		<h1>ANGULAR_PLAIN</h1>
		<absolute-island component="Counter" framework="react" hydrate="load"></absolute-island>
	\`
})
export class NgPlain {}
`,
	'src/frontend/react/pages/ReactPlain.tsx': `import { Island } from '@absolutejs/absolute/react';

const Article = ({ count }: { count: number }) => (
	<article data-testid="article">
		<p data-testid="article-count">ARTICLE_COUNT {count}</p>
		<Island component="Counter" framework="react" props={{}} />
	</article>
);

export const ReactPlain = ({ count, renderedAt }: { count: number; renderedAt: Date }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>React plain</title>
		</head>
		<body>
			<h1 data-testid="heading">REACT_PLAIN</h1>
			<p data-testid="year">YEAR {renderedAt.getUTCFullYear()}</p>
			<p data-testid="count">COUNT {count}</p>
			<form action="/add" data-absolute-action method="post">
				<input defaultValue="2" name="by" />
				<button data-testid="add" type="submit">add</button>
			</form>
			<Island
				component="Tabs"
				framework="svelte"
				props={{}}
				slots={{
					first: <Article count={count} />,
					second: <p data-testid="held-count">HELD_COUNT {count}</p>
				}}
			/>
		</body>
	</html>
);
`,
	'src/frontend/svelte/pages/SveltePlain.svelte': `<script lang="ts">
	let { count }: { count: number } = $props();
</script>

<h1>SVELTE_PLAIN</h1>
<p>COUNT {count}</p>
<Island framework="react" component="Counter" props={{}} />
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
	<span data-testid="active">{active}</span>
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
	root = await mkdtemp(join(tmpdir(), 'absolute-server-only-pages-'));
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

const countIn = async (page: Page, testId: string) =>
	Number((await textOf(page, testId)).replace(/\D+/g, ''));

const waitForIslands = (page: Page, count: number) =>
	page.waitForFunction(
		(expected) =>
			document.querySelectorAll(
				'[data-island="true"][data-hydrated="true"]'
			).length === expected,
		count
	);

/* Opens `path` with console and uncaught errors collected, runs `check`,
 * then asserts nothing was reported. */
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
		await check(page);
		expect(
			messages.filter((message) => /hydrat|mismatch|error/i.test(message))
		).toEqual([]);
	} finally {
		await session.close();
	}
};

type PageCase = { heading: string; islands: number; path: string };
type PageEdit = { file: string; from: string; path: string; to: string };

const PAGES: PageCase[] = [
	{ heading: 'REACT_PLAIN', islands: 2, path: '/react' },
	{ heading: 'SVELTE_PLAIN', islands: 1, path: '/svelte' },
	{ heading: 'ANGULAR_PLAIN', islands: 1, path: '/angular' }
];

describe(`pages that do not hydrate (${MODE})`, () => {
	for (const { heading, path } of PAGES)
		test(`${path} ships no page JavaScript`, async () => {
			const response = await fetch(url(path));
			const served = await response.text();
			// The dev HMR client's own source names these globals.
			const html = served.replace(
				/<script[^>]*data-hmr-client[^>]*>[\s\S]*?<\/script>/,
				''
			);
			const modules = [
				...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)
			].map((match) => match[1] ?? '');

			expect(response.status).toBe(200);
			expect(html).toContain(heading);
			// Only the islands bootstrap loads.
			expect(modules.every((src) => src.includes('/islands/'))).toBe(
				true
			);
			expect(html).not.toMatch(/import\(["'][^"']*indexes/);
			expect(html).not.toContain('__INITIAL_PROPS__');
			expect(html).not.toContain('__ABS_ANGULAR_REQUEST_CONTEXT__');
			expect(html).not.toContain('__ABS_SLOT_HYDRATION_PENDING__');
			// The dev HMR client, in dev only.
			expect(served.includes('data-hmr-client')).toBe(MODE === 'dev');
		});

	test('the build makes no client entry for them', async () => {
		const keys: string[] = await (
			await fetch(url('/manifest-keys'))
		).json();

		for (const page of ['ReactPlain', 'SveltePlain', 'NgPlain']) {
			expect(keys).not.toContain(`${page}Index`);
			expect(keys.some((key) => key.startsWith(page))).toBe(
				page !== 'ReactPlain'
			);
		}
	});

	test('props that would not serialize are fine: they stay on the server', async () => {
		const html = await (await fetch(url('/react'))).text();

		expect(html).toContain('YEAR <!-- -->2031');
	});

	for (const { islands, path } of PAGES)
		test(`${path}: its islands hydrate`, async () => {
			await onPage(path, async (page) => {
				await waitForIslands(page, islands);
				await page.getByTestId('counter').first().click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="counter"]')
							?.textContent === 'CLICKS 1'
				);
			});
		}, 60_000);

	test('a form action refreshes the page, and the content in an island’s slots, in place', async () => {
		await onPage('/react', async (page) => {
			await waitForIslands(page, 2);
			const before = await countIn(page, 'count');
			let loads = 0;
			page.on('load', () => {
				loads += 1;
			});
			await page.getByTestId('counter').click();

			await page.getByTestId('add').click();
			await page.waitForFunction(
				(expected) =>
					document.querySelector('[data-testid="count"]')
						?.textContent === `COUNT ${expected}`,
				before + 2
			);
			// The tab on screen, and the island nested in it, kept.
			expect(await countIn(page, 'article-count')).toBe(before + 2);
			expect(await textOf(page, 'counter')).toBe('CLICKS 1');
			// The tab held while another was on screen.
			await page.getByTestId('tab-1').click();
			expect(await countIn(page, 'held-count')).toBe(before + 2);
			expect(loads).toBe(0);
		});
	}, 60_000);
});

if (MODE === 'dev')
	describe('editing a page that does not hydrate (dev)', () => {
		const edits: PageEdit[] = [
			{
				file: 'src/frontend/react/pages/ReactPlain.tsx',
				from: 'REACT_PLAIN</h1>',
				path: '/react',
				to: 'REACT_EDITED</h1>'
			},
			{
				file: 'src/frontend/svelte/pages/SveltePlain.svelte',
				from: '<h1>SVELTE_PLAIN</h1>',
				path: '/svelte',
				to: '<h1>SVELTE_EDITED</h1>'
			},
			{
				file: 'src/frontend/angular/pages/ng-plain.ts',
				from: '<h1>ANGULAR_PLAIN</h1>',
				path: '/angular',
				to: '<h1>ANGULAR_EDITED</h1>'
			}
		];

		edits.forEach(({ file, from, path, to }) =>
			test(`${path} reloads with the new code`, async () => {
				const session = await openPage(url(path));
				try {
					const { page } = session;
					await page.waitForFunction(() =>
						Boolean(Reflect.get(window, '__HMR_FRAMEWORK__'))
					);
					const source = join(root, file);
					const original = await readFile(source, 'utf8');
					const marker = to.replace(/<[^>]*>/g, '');
					await writeFile(source, original.replace(from, to));
					await page.waitForFunction(
						(text) =>
							document.body.textContent?.includes(text) ?? false,
						marker,
						{ timeout: 30_000 }
					);
				} finally {
					await session.close();
				}
			}, 60_000)
		);
	});
