import type { Component as VueComponent } from 'vue';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Component as SvelteComponent } from 'svelte';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { build } from '../../../src/core/build';
import { setCurrentIslandManifest } from '../../../src/core/islandPageContext';
import { handleSveltePageRequest } from '../../../src/svelte/pageHandler';
import { handleVuePageRequest } from '../../../src/vue/pageHandler';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { unservedPath } from '../../helpers/unservedPath';

/* `<Hydrate never>` on Vue and Svelte pages (React has its own file).
 *
 * The region holds an async component — something only the server can
 * render — and a second root. The page around it hydrates and keeps its
 * state; the region's markup is left as the server sent it, with no
 * hydration warning. After the server's data changes, `invalidate()`
 * gives the mounted page new props: the region shows the new server
 * rendering, and the counter outside it still has its clicks. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const fixtureRoot = join(
	repoRoot,
	'.test-builds',
	`hydrate-never-${process.pid}`
);
const INVALIDATE = resolve(repoRoot, 'src/client/invalidate').replace(
	/\\/g,
	'/'
);

const VUE_REPORT = `<script setup lang="ts">
const props = defineProps<{ version: number }>();
await new Promise((done) => setTimeout(done, 5));
</script>

<template>
	<p id="report">report v{{ props.version }} from the region-only component</p>
</template>
`;

const VUE_PAGE = `<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Hydrate } from '@absolutejs/absolute/vue/components';
import { invalidate } from '${INVALIDATE}';
import Report from '../components/Report.vue';

const props = defineProps<{ version: number }>();
const clicks = ref(0);
onMounted(() => Reflect.set(window, '__pageHydrated', true));
const refresh = async () => {
	Reflect.set(window, '__outcome', await invalidate());
};
</script>

<template>
	<main id="page">
		<button id="clicks" type="button" @click="clicks += 1">clicks {{ clicks }}</button>
		<p id="outside">outside v{{ props.version }}</p>
		<button id="refresh" type="button" @click="refresh">refresh</button>
		<Hydrate never>
			<Report :version="props.version" />
			<p id="second">second root</p>
		</Hydrate>
	</main>
</template>
`;

const SVELTE_REPORT = `<script lang="ts">
	let { version }: { version: number } = $props();
</script>

<p id="report">report v{version} from the region-only component</p>
`;

const SVELTE_PAGE = `<script lang="ts">
	import { onMount } from 'svelte';
	import Hydrate from '@absolutejs/absolute/svelte/components/Hydrate.svelte';
	import { invalidate } from '${INVALIDATE}';
	import Report from '../components/Report.svelte';

	let { version }: { version: number } = $props();
	let clicks = $state(0);
	onMount(() => Reflect.set(window, '__pageHydrated', true));
	const refresh = async () => {
		Reflect.set(window, '__outcome', await invalidate());
	};
</script>

<main id="page">
	<button id="clicks" type="button" onclick={() => (clicks += 1)}>clicks {clicks}</button>
	<p id="outside">outside v{version}</p>
	<button id="refresh" type="button" onclick={refresh}>refresh</button>
	<Hydrate never>
		<Report {version} />
		<p id="second">second root</p>
	</Hydrate>
</main>
`;

type ServedApp = {
	baseUrl: string;
	state: { version: number };
	stop: () => void;
};

let app: ServedApp | undefined;

const contentType = (path: string) => {
	if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
	if (path.endsWith('.css')) return 'text/css; charset=utf-8';

	return 'application/octet-stream';
};

beforeAll(async () => {
	await ensureDistBuild();
	const write = async (path: string, content: string) => {
		await mkdir(join(fixtureRoot, path, '..'), { recursive: true });
		await writeFile(join(fixtureRoot, path), content);
	};
	await write('vue/components/Report.vue', VUE_REPORT);
	await write('vue/pages/RegionVue.vue', VUE_PAGE);
	await write('svelte/components/Report.svelte', SVELTE_REPORT);
	await write('svelte/pages/RegionSvelte.svelte', SVELTE_PAGE);

	const rel = (path: string) =>
		relative(process.cwd(), join(fixtureRoot, path));
	const result = await build({
		buildDirectory: rel('build'),
		mode: 'production',
		options: { throwOnError: true },
		svelteDirectory: rel('svelte'),
		vueDirectory: rel('vue')
	});
	const manifest = result?.manifest ?? {};
	const buildDir = join(fixtureRoot, 'build');
	const state: ServedApp['state'] = { version: 1 };
	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			const { pathname } = new URL(request.url);
			setCurrentIslandManifest(manifest, buildDir);
			if (pathname === '/vue')
				return handleVuePageRequest<VueComponent>({
					headTag: '<head><title>Vue region</title></head>',
					indexPath: manifest.RegionVueIndex ?? '',
					pagePath: manifest.RegionVue ?? '',
					props: { version: state.version },
					request
				});
			if (pathname === '/svelte')
				return handleSveltePageRequest<
					SvelteComponent<{ version: number }>
				>({
					indexPath: manifest.RegionSvelteIndex ?? '',
					pagePath: manifest.RegionSvelte ?? '',
					props: { version: state.version },
					request
				});
			if (extname(pathname) === '') return unservedPath(pathname);
			const filePath = join(buildDir, pathname);
			if (!existsSync(filePath))
				return new Response(null, { status: 404 });

			return new Response(Bun.file(filePath), {
				headers: { 'Content-Type': contentType(filePath) }
			});
		}
	});
	app = {
		baseUrl: `http://localhost:${server.port}`,
		state,
		stop: () => server.stop(true)
	};
}, 300_000);

afterAll(async () => {
	app?.stop();
	await rm(fixtureRoot, { force: true, recursive: true });
});

describe.each([
	['vue', '/vue'],
	['svelte', '/svelte']
] as const)('<Hydrate never> on a %s page', (_framework, path) => {
	test('the server renders the region, the browser leaves it alone, a refresh renders it again', async () => {
		if (!app) throw new Error('fixture app is not running');
		app.state.version = 1;
		const html = await (await fetch(`${app.baseUrl}${path}`)).text();
		expect(html).toContain('report v1 from the region-only component');
		expect(html).toContain('data-absolute-region="never"');

		const errors: string[] = [];
		const messages: string[] = [];
		const scripts: string[] = [];
		const session = await openPage(`${app.baseUrl}${path}`, {
			consoleLog: (message) => messages.push(message),
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
				page.on('response', async (response) => {
					if (response.request().resourceType() !== 'script') return;
					scripts.push(await response.text().catch(() => ''));
				});
			}
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() => Reflect.get(window, '__pageHydrated') === true,
				undefined,
				{ timeout: 30_000 }
			);
			await page.click('#clicks');
			await page.click('#clicks');
			await page.waitForFunction(
				() =>
					document.querySelector('#clicks')?.textContent?.trim() ===
					'clicks 2'
			);
			expect((await page.textContent('#report'))?.trim()).toBe(
				'report v1 from the region-only component'
			);
			expect(await page.textContent('#second')).toBe('second root');

			await page.evaluate(() =>
				Reflect.set(window, '__sameDocument', true)
			);
			app.state.version = 2;
			await page.click('#refresh');
			await page.waitForFunction(
				() => Reflect.get(window, '__outcome') !== undefined,
				undefined,
				{ timeout: 10_000 }
			);
			expect(
				await page.evaluate(() => Reflect.get(window, '__outcome'))
			).toBe('updated');
			expect((await page.textContent('#report'))?.trim()).toBe(
				'report v2 from the region-only component'
			);
			expect(await page.textContent('#second')).toBe('second root');
			expect((await page.textContent('#outside'))?.trim()).toBe(
				'outside v2'
			);
			expect((await page.textContent('#clicks'))?.trim()).toBe(
				'clicks 2'
			);
			expect(
				await page.evaluate(() => Reflect.get(window, '__sameDocument'))
			).toBe(true);
			expect(errors).toEqual([]);
			// The region's component is not in the browser's code at all.
			expect(scripts.length).toBeGreaterThan(0);
			expect(
				scripts.filter((script) =>
					script.includes('from the region-only component')
				)
			).toEqual([]);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|\[Vue warn\]|svelte/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 120_000);
});
