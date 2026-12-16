import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { linkNodeModules } from '../../helpers/fileRoutesFixture';

/* Islands written in a file-route layout persist across the routes under it
 * with NO `persist` key in the source: the build derives one from the URL
 * the layout wraps (build/layoutIslandPersist.ts).
 *
 * The four root layouts — React, Svelte, Vue and Angular — each render the
 * same island, so the derived key is the same in all four and one instance
 * crosses every framework boundary. A nested layout's island lives only
 * while the routes under it do. An island with `persist={false}` is
 * re-created, which is the control: deriving a key for everything would
 * pass the first two checks too.
 *
 * "The island is on the page" proves nothing — a re-created one looks the
 * same. What tells them apart is the live element's identity, the mount
 * count, the destroy flag and what was typed into it. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PORT = 4537;
const READY_ATTEMPTS = 240;
const READY_INTERVAL_MS = 250;

/* One island component per role, each counting its own mounts and noting
 * its own destruction, with an input to carry DOM state. */
const probeIsland = (name: string) => `<script lang="ts">
	import { onDestroy, onMount } from 'svelte';

	const record = (field: string, update: (value: number) => number) => {
		if (typeof window === 'undefined') return;
		const bag = (Reflect.get(window, field) ?? {}) as Record<string, number>;
		bag['${name}'] = update(bag['${name}'] ?? 0);
		Reflect.set(window, field, bag);
	};

	onMount(() => record('__mounts', (count) => count + 1));
	onDestroy(() => record('__destroyed', () => 1));
</script>

<div id="island-${name}">
	<input id="draft-${name}" />
</div>
`;

const svelteLayoutIsland = `<Island component="Probe" framework="svelte" props={{}} />`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build',
	fileRoutes: { output: './routes.gen.ts' },
	islands: { registry: './islands/registry.ts' },
	navigation: true,
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`,
	'angular/routes/a.ts': `import { Component } from '@angular/core';

@Component({
	selector: 'abs-page-a',
	standalone: true,
	template: \`<p id="page-a">A <a href="/r" id="a-to-r">r</a></p>\`
})
export class PageA {}
`,
	'angular/routes/layout.ts': `import { Component } from '@angular/core';
import { Island } from '@absolutejs/absolute/angular';

@Component({
	imports: [Island],
	selector: 'abs-ng-root',
	standalone: true,
	template: \`<div id="ng-root">
		<absolute-island component="Probe" framework="svelte" hydrate="load"></absolute-island>
		<ng-content />
	</div>\`
})
export class NgRoot {}
`,
	'islands/Badge.svelte': probeIsland('Badge'),
	'islands/Fresh.svelte': probeIsland('Fresh'),
	'islands/Probe.svelte': probeIsland('Probe'),
	'islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import Badge from './Badge.svelte';
import Fresh from './Fresh.svelte';
import Probe from './Probe.svelte';

export const islandRegistry = defineIslandRegistry({ svelte: { Badge, Fresh, Probe } });
`,
	'package.json': `{ "name": "layout-island-persist-app", "private": true, "type": "module" }
`,
	'react/routes/blog/layout.tsx': `import { Island } from '@absolutejs/absolute/react';
import type { ReactNode } from 'react';

export default function BlogLayout({ children }: { children: ReactNode }) {
	return (
		<section id="blog-layout">
			<Island component="Badge" framework="svelte" props={{}} />
			{children}
		</section>
	);
}
`,
	'react/routes/blog/one.tsx': `export default function One() {
	return <p id="page-one">ONE <a href="/blog/two" id="to-two">two</a></p>;
}
`,
	'react/routes/blog/two.tsx': `export default function Two() {
	return <p id="page-two">TWO <a href="/r" id="two-to-r">r</a></p>;
}
`,
	'react/routes/layout.tsx': `import { Island } from '@absolutejs/absolute/react';
import type { ReactNode } from 'react';

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<title>Layout islands</title>
			</head>
			<body>
				<div id="react-root">
					<Island component="Probe" framework="svelte" props={{}} />
					<Island component="Fresh" framework="svelte" persist={false} props={{}} />
					{children}
				</div>
			</body>
		</html>
	);
}
`,
	'react/routes/r.tsx': `export default function R() {
	return (
		<p id="page-r">
			R <a href="/blog/one" id="to-blog">blog</a> <a href="/s" id="to-s">s</a>
		</p>
	);
}
`,
	'server.ts': `import { Elysia } from 'elysia';
import { fileRoutes, networking, prepare } from '@absolutejs/absolute';
import { routeTree } from './routes.gen';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.use(fileRoutes(routeTree, manifest))
	.use(networking);
`,
	'svelte/routes/layout.svelte': `<script lang="ts">
	import Island from '@absolutejs/absolute/svelte/Island.svelte';

	let { children }: { children: () => unknown } = $props();
</script>

<div id="svelte-root">
	${svelteLayoutIsland}
	{@render children()}
</div>
`,
	'svelte/routes/s.svelte': `<p id="page-s">S <a href="/v" id="s-to-v">v</a></p>
`,
	'vue/routes/layout.vue': `<script setup lang="ts">
import { Island } from '@absolutejs/absolute/vue';
</script>

<template>
	<div id="vue-root">
		<Island component="Probe" framework="svelte" :props="{}" />
		<slot />
	</div>
</template>
`,
	'vue/routes/v.vue': `<template>
	<p id="page-v">V <a href="/a" id="v-to-a">a</a></p>
</template>
`
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const base = `http://localhost:${PORT}`;

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-layout-persist-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	server = Bun.spawn(
		['bun', CLI_ENTRY, 'start', 'server.ts', '--outdir', 'start-build'],
		{
			cwd: root,
			env: {
				...process.env,
				FORCE_COLOR: '0',
				NODE_ENV: 'production',
				PORT: String(PORT),
				TELEMETRY_OFF: '1'
			},
			stderr: 'inherit',
			stdout: 'pipe'
		}
	);
	for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
		const ok = await fetch(`${base}/r`)
			.then((response) => response.status === 200)
			.catch(() => false);
		if (ok) return;
		await Bun.sleep(READY_INTERVAL_MS);
	}
	throw new Error('timed out waiting for the production server');
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const counts = (page: Page, field: '__destroyed' | '__mounts') =>
	page.evaluate(
		(name) => ({ ...(Reflect.get(window, name) ?? {}) }),
		field
	) as Promise<Record<string, number>>;

/* The live Probe element is the one remembered on the first page. */
const sameProbe = (page: Page) =>
	page.evaluate(
		() =>
			Reflect.get(window, '__probe') ===
			document.getElementById('island-Probe')
	);

const go = async (page: Page, link: string, arrived: string) => {
	await page.click(link);
	await page.waitForSelector(arrived, { timeout: 20_000 });
	// Wait for the swapped-in page's islands to settle.
	await page.waitForFunction(
		() =>
			Array.from(document.querySelectorAll('[data-island="true"]')).every(
				(element) => element.getAttribute('data-hydrated') === 'true'
			),
		undefined,
		{ timeout: 20_000 }
	);
};

describe('islands in a file-route layout', () => {
	test('persist with no key, across routes and frameworks', async () => {
		const errors: string[] = [];
		const session = await openPage(`${base}/r`, {
			waitUntil: 'load',
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
			}
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() => {
					const mounts = Reflect.get(window, '__mounts') as
						Record<string, number> | undefined;

					return mounts?.Probe === 1 && mounts.Fresh === 1;
				},
				undefined,
				{ timeout: 30_000 }
			);
			// The derived key is in the markup, and not on the opted-out one.
			expect(
				await page.evaluate(() =>
					Array.from(
						document.querySelectorAll('[data-island="true"]')
					).map((element) => [
						element.getAttribute('data-component'),
						element.getAttribute('data-absolute-persist')
					])
				)
			).toEqual([
				['Probe', 'layout:/:svelte:Probe'],
				['Fresh', null]
			]);
			await page.fill('#draft-Probe', 'kept');
			await page.evaluate(() => {
				Reflect.set(
					window,
					'__probe',
					document.getElementById('island-Probe')
				);
				Reflect.set(window, '__sameDocument', true);
			});

			// Into the nested layout: the root island stays, the opted-out
			// one is re-created, the nested layout's island mounts.
			await go(page, '#to-blog', '#page-one');
			expect(await sameProbe(page)).toBe(true);
			expect(await counts(page, '__mounts')).toEqual({
				Badge: 1,
				Fresh: 2,
				Probe: 1
			});
			expect((await counts(page, '__destroyed')).Fresh).toBe(1);

			// Within the nested layout, its island stays too.
			await go(page, '#to-two', '#page-two');
			expect((await counts(page, '__mounts')).Badge).toBe(1);
			expect((await counts(page, '__destroyed')).Badge).toBeUndefined();

			// Out of it: torn down with the layout that declared it.
			await go(page, '#two-to-r', '#page-r');
			expect((await counts(page, '__destroyed')).Badge).toBe(1);
			expect(await sameProbe(page)).toBe(true);

			// Across every framework's root layout, one instance.
			for (const [link, arrived] of [
				['#to-s', '#page-s'],
				['#s-to-v', '#page-v'],
				['#v-to-a', '#page-a'],
				['#a-to-r', '#page-r']
			] as const) {
				await go(page, link, arrived);
				expect({ arrived, same: await sameProbe(page) }).toEqual({
					arrived,
					same: true
				});
			}
			expect((await counts(page, '__mounts')).Probe).toBe(1);
			expect((await counts(page, '__destroyed')).Probe).toBeUndefined();
			expect(await page.inputValue('#draft-Probe')).toBe('kept');
			// All of it soft: never a document load.
			expect(
				await page.evaluate(() => Reflect.get(window, '__sameDocument'))
			).toBe(true);
			expect(errors).toEqual([]);
		} finally {
			await session.close();
		}
	}, 300_000);
});
