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

/* Island slots from HTML and Angular pages (docs/ISLAND_SLOTS_PLAN.md,
 * step 3). Inside `<absolute-island>`, each `<absolute-slot name>` child
 * holds that slot's content. An HTML page writes it in its source; an
 * Angular page renders it, so it can bind. The content holds an island of
 * its own, which the old lowering cut short at.
 *
 *   /html            an HTML page
 *   /angular-plain   an Angular page that does not hydrate, with the
 *                    plain element (CUSTOM_ELEMENTS_SCHEMA)
 *
 * Not here: an Angular page that imports `Island`. Its server component
 * renders no children yet, and a page importing it only compiles against
 * the published declaration files, which this source-run fixture lacks.
 *
 * Runs `absolute start`, or `absolute dev` with ISLAND_HOSTS_MODE=dev,
 * against this checkout's sources (a stand-in package in node_modules). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.ISLAND_HOSTS_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4677 : 4676;
const ISLANDS_PER_PAGE = 2;

const slotsFor = (prefix: string, binding: string) => `
	<absolute-slot name="first">
		<article data-testid="${prefix}-article">${binding}
			<absolute-island component="Counter" framework="react" hydrate="load"></absolute-island>
		</article>
	</absolute-slot>
	<absolute-slot name="second">
		<p data-testid="${prefix}-second">${prefix.toUpperCase()}_SECOND</p>
		<absolute-island component="Later" framework="react" hydrate="load"></absolute-island>
	</absolute-slot>`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react',
	svelteDirectory: './src/frontend/svelte'
});
`,
	'package.json': JSON.stringify({
		name: 'island-hosts-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, handleHTMLPageRequest, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/html', () => handleHTMLPageRequest(asset(manifest, 'SlotsPage')))
	.get('/angular-plain', ({ request }) =>
		handleAngularPageRequest({ client: 'none', pagePath: asset(manifest, 'NgPlain'), request })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/ng-plain.ts': `import { Component, CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';

@Component({
	schemas: [CUSTOM_ELEMENTS_SCHEMA],
	selector: 'ng-plain',
	standalone: true,
	template: \`
		<h1>ANGULAR_PLAIN</h1>
		<absolute-island component="Tabs" framework="svelte">${slotsFor('plain', '{{ title }}')}
		</absolute-island>
	\`
})
export class NgPlain {
	title = 'PLAIN_ARTICLE';
}
`,
	'src/frontend/html/pages/SlotsPage.html': `<!doctype html>
<html lang="en">
	<head><meta charset="utf-8" /><title>HTML slots</title></head>
	<body>
		<h1>HTML_HOST</h1>
		<absolute-island component="Tabs" framework="svelte">${slotsFor('html', 'HTML_ARTICLE')}
		</absolute-island>
	</body>
</html>
`,
	'src/frontend/react/pages/Placeholder.tsx': `export const Placeholder = () => <p>placeholder</p>;
`,
	'src/frontend/svelte/pages/Placeholder.svelte': `<p>placeholder</p>
`,
	'src/islands/Counter.tsx': `import { useState } from 'react';

export const Counter = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="counter" onClick={() => setClicks(clicks + 1)} type="button">CLICKS {clicks}</button>;
};
`,
	'src/islands/Later.tsx': `import { useState } from 'react';

export const Later = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="later" onClick={() => setClicks(clicks + 1)} type="button">LATER {clicks}</button>;
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Counter } from './Counter';
import { Later } from './Later';
import Tabs from './Tabs.svelte';

export const islandRegistry = defineIslandRegistry({
	react: { Counter, Later },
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
	root = await mkdtemp(join(tmpdir(), 'absolute-island-hosts-'));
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

type HostCase = { article: string; path: string; prefix: string };

const HOSTS: HostCase[] = [
	{ article: 'HTML_ARTICLE', path: '/html', prefix: 'html' },
	{ article: 'PLAIN_ARTICLE', path: '/angular-plain', prefix: 'plain' }
];

const textOf = async (page: Page, testId: string) =>
	(await page.getByTestId(testId).textContent()) ?? '';

describe(`island slots from HTML and Angular pages (${MODE})`, () => {
	HOSTS.forEach(({ article, path, prefix }) => {
		test(`${path}: the content is placed in the island, nested island and all`, async () => {
			const html = await (await fetch(url(path))).text();
			// Marker elements, not the text: the dev HMR client's source names it.
			const markers = html.match(/<div[^>]*data-island="true"/g) ?? [];

			expect(html).toContain(article);
			expect(html).not.toContain('<absolute-island');
			// The second tab's island too, waiting in its template.
			expect(markers.length).toBe(ISLANDS_PER_PAGE + 1);
			// The article sits inside the Tabs island's own slot.
			expect(html).toMatch(
				new RegExp(
					`data-component="Tabs"[\\s\\S]*<absolute-slot[^>]*name="first"[^>]*>[\\s\\S]*${article}`
				)
			);
		});

		test(`${path}: the tabs keep it, and the nested island works`, async () => {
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
					ISLANDS_PER_PAGE
				);
				expect(await textOf(page, `${prefix}-article`)).toContain(
					article
				);
				await page.getByTestId('counter').click();
				await page.getByTestId('tab-1').click();
				await page.waitForFunction(
					(testId) =>
						document.querySelector(`[data-testid="${testId}"]`) !==
						null,
					`${prefix}-second`
				);
				expect(
					await page.getByTestId(`${prefix}-article`).isVisible()
				).toBe(false);
				await page.getByTestId('tab-0').click();
				expect(
					await page.getByTestId(`${prefix}-article`).isVisible()
				).toBe(true);
				expect(await textOf(page, 'counter')).toBe('CLICKS 1');

				// The island in the second tab came out of its template when
				// the tab was first shown: it works, and keeps its state.
				await page.getByTestId('tab-1').click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="later"]') !== null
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
					messages.filter((message) =>
						/hydrat|mismatch|error|NG0/i.test(message)
					)
				).toEqual([]);
			} finally {
				await session.close();
			}
		}, 60_000);
	});
});
