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
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* Island slots from an Angular page that hydrates and imports `Island`
 * (docs/ISLAND_SLOTS_PLAN.md, step 3). The server `Island` projects its
 * `<absolute-slot name>` children, which the page's lowering places in
 * the island; the browser `Island` adopts the island the server rendered,
 * slot content and all, while Angular hydrates the page around it.
 *
 * Built against dist/, as an app gets the package: a page that imports
 * `Island` compiles only against the published declaration files. Runs
 * `absolute start`, or `absolute dev` with ANGULAR_ISLAND_SLOTS_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.ANGULAR_ISLAND_SLOTS_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4679 : 4678;
const ISLAND_COUNT = 3;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react',
	svelteDirectory: './src/frontend/svelte'
});
`,
	'package.json': JSON.stringify({
		name: 'angular-island-slots-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', ({ request }) =>
		handleAngularPageRequest({ indexPath: asset(manifest, 'NgHostIndex'), pagePath: asset(manifest, 'NgHost'), request })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/ng-host.ts': `import { Component, CUSTOM_ELEMENTS_SCHEMA, signal } from '@angular/core';
import { Island } from '@absolutejs/absolute/angular';

@Component({
	imports: [Island],
	schemas: [CUSTOM_ELEMENTS_SCHEMA],
	selector: 'ng-host',
	standalone: true,
	template: \`
		<button data-testid="ng-counter" type="button" (click)="clicks.set(clicks() + 1)">NG {{ clicks() }}</button>
		<absolute-island component="Tabs" framework="svelte">
			<absolute-slot name="first">
				<article data-testid="article">{{ title }}
					<absolute-island component="Counter" framework="react"></absolute-island>
				</article>
			</absolute-slot>
			<absolute-slot name="second"><p data-testid="second">NG_SECOND</p></absolute-slot>
		</absolute-island>
		<absolute-island component="NgTabs" framework="angular">
			<absolute-slot name="first"><p data-testid="ng-first">NG_TABS_FIRST</p></absolute-slot>
			<absolute-slot name="second"><p data-testid="ng-second">NG_TABS_SECOND</p></absolute-slot>
		</absolute-island>
	\`
})
export class NgHost {
	clicks = signal(0);
	title = 'NG_ARTICLE';
}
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
	'src/islands/NgTabs.ts': `import { Component, signal } from '@angular/core';
import { HydrateRegionComponent, IslandSlotComponent, JsonLdComponent } from '@absolutejs/absolute/angular/components';

/* An Angular island placing slots with the helper, no schema: one
 * element whose name attribute changes with the tab. It also holds two
 * more of the package's components, one that injects and one with host
 * attributes: in production they must run in the island's own Angular,
 * not a second copy loaded from node_modules. */
@Component({
	imports: [HydrateRegionComponent, IslandSlotComponent, JsonLdComponent],
	selector: 'ng-tabs',
	standalone: true,
	template: \`
		<button data-testid="ng-tab-0" type="button" (click)="active.set(0)">first</button>
		<button data-testid="ng-tab-1" type="button" (click)="active.set(1)">second</button>
		<absolute-slot [attr.name]="active() === 0 ? 'first' : 'second'"></absolute-slot>
		<absolute-region><span data-testid="ng-region">NG_REGION</span></absolute-region>
		<absolute-json-ld [schema]="{ '@type': 'Thing', name: 'NG_JSON_LD' }"></absolute-json-ld>
	\`
})
export class NgTabs {
	active = signal(0);
}
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Counter } from './Counter';
import { NgTabs } from './NgTabs';
import Tabs from './Tabs.svelte';

export const islandRegistry = defineIslandRegistry({
	angular: { NgTabs },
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

/* Every package from the repo's node_modules, with @absolutejs/absolute as
 * this checkout (its dist/). */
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
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-island-slots-'));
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

describe(`island slots from an Angular page that imports Island (${MODE})`, () => {
	test('the content, rendered by Angular, is placed in the island', async () => {
		const html = await (await fetch(url('/'))).text();

		expect(html).not.toContain('<absolute-island');
		expect(html.match(/<div[^>]*data-island="true"/g)?.length).toBe(
			ISLAND_COUNT
		);
		expect(html).toMatch(
			/data-component="Tabs"[\s\S]*<absolute-slot[^>]*name="first"[^>]*>[\s\S]*NG_ARTICLE/
		);
	});

	test('the package’s components render inside an Angular island', async () => {
		const html = await (await fetch(url('/'))).text();
		const island = html.slice(html.indexOf('data-component="NgTabs"'));

		expect(island).toMatch(
			/<absolute-region[^>]*data-absolute-region="never"[^>]*>[\s\S]*NG_REGION/
		);
		expect(island).toMatch(
			/<script type="application\/ld\+json">[^<]*NG_JSON_LD/
		);
	});

	test('the page hydrates, and the islands keep the content', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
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
			// Angular hydrated the page around the islands.
			await page.getByTestId('ng-counter').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="ng-counter"]')
						?.textContent === 'NG 1'
			);
			expect(await textOf(page, 'article')).toContain('NG_ARTICLE');
			await page.getByTestId('counter').click();
			await page.getByTestId('tab-1').click();
			await page.waitForFunction(
				() => document.querySelector('[data-testid="second"]') !== null
			);
			await page.getByTestId('tab-0').click();
			expect(await page.getByTestId('article').isVisible()).toBe(true);
			expect(await textOf(page, 'counter')).toBe('CLICKS 1');
			// The Angular island's helper slot: renamed by a binding, it
			// shows each tab's own content.
			expect(await textOf(page, 'ng-first')).toBe('NG_TABS_FIRST');
			await page.getByTestId('ng-tab-1').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="ng-second"]') !==
						null &&
					document.querySelector('[data-testid="ng-first"]') === null
			);
			await page.getByTestId('ng-tab-0').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="ng-first"]') !== null
			);
			// One copy of each island: the browser Island adopted them.
			expect(
				await page.evaluate(
					() =>
						document.querySelectorAll('[data-testid="article"]')
							.length
				)
			).toBe(1);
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
