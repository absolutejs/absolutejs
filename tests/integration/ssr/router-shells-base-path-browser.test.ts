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
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { getAvailablePort } from '../../helpers/ports';

/* A router shell in each framework, in an app with `basePath: '/sub'`.
 *
 * The routes are written from the root (`/react/inner`); the browser is at
 * `/sub/react/inner`. Each router has to take the prefix off what it
 * matches and put it back on what it writes, and render the same links on
 * the server as in the browser, or a click inside the shell leaves the app
 * and a page loaded at a sub-route renders nothing (or mismatches when it
 * hydrates).
 *
 * Every shell is driven two ways: started directly (the server takes the
 * prefix off, plugins/basePathPrefix.ts), and behind a proxy that strips
 * it before the request arrives, as PAAS serves a Studio project.
 *
 * Driven as a real installed app, as angular-router-page-navigation-browser
 * explains: Angular's SSR does not run in-process. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const BASE = '/sub';

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	basePath: '${BASE}',
	buildDirectory: './build',
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`,
	'angular/pages/ng-shell.ts': `import { Component } from '@angular/core';
import { RouterLink, RouterOutlet, type Routes } from '@angular/router';

@Component({
	selector: 'ng-home',
	standalone: true,
	template: '<p id="home-text">HOME</p>'
})
export class NgHomeComponent {}

@Component({
	selector: 'ng-inner',
	standalone: true,
	template: '<p id="inner-text">INNER</p>'
})
export class NgInnerComponent {}

export const routes: Routes = [
	{ component: NgHomeComponent, path: '' },
	{ component: NgInnerComponent, path: 'inner' }
];

@Component({
	imports: [RouterLink, RouterOutlet],
	selector: 'ng-shell',
	standalone: true,
	template: '<a routerLink="/inner" id="to-inner">inner</a><router-outlet />'
})
export class NgShell {
	ngOnInit() {
		if (typeof window !== 'undefined') Reflect.set(window, '__hydrated', true);
	}
}
`,
	'package.json': `{ "name": "router-shells-base-path-app", "private": true, "type": "module" }
`,
	'react/pages/ReactShell.tsx': `import { useEffect } from 'react';
import { Link, UniversalRouter } from '@absolutejs/absolute/react/router';
import { Route, Routes } from 'react-router';

export const ReactShell = ({ url }: { url?: string }) => {
	useEffect(() => {
		Reflect.set(window, '__hydrated', true);
	}, []);

	return (
		<html lang="en">
			<head>
				<title>React shell</title>
			</head>
			<body>
				<UniversalRouter url={url}>
					<Link href="/react/inner" id="to-inner" prefetch="none">
						inner
					</Link>
					<Routes>
						<Route element={<p id="home-text">HOME</p>} path="/react" />
						<Route element={<p id="inner-text">INNER</p>} path="/react/inner" />
					</Routes>
				</UniversalRouter>
			</body>
		</html>
	);
};
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { ReactShell } from './react/pages/ReactShell';

const { absolutejs, manifest } = await prepare();

const react = ({ request }: { request: Request }) =>
	handleReactPageRequest({
		index: asset(manifest, 'ReactShellIndex'),
		Page: ReactShell,
		props: { url: request.url },
		request
	});
const svelte = ({ request }: { request: Request }) =>
	handleSveltePageRequest({
		indexPath: asset(manifest, 'SvelteShellIndex'),
		pagePath: asset(manifest, 'SvelteShell'),
		props: { url: request.url },
		request
	});
const vue = ({ request }: { request: Request }) =>
	handleVuePageRequest({
		indexPath: asset(manifest, 'VueShellIndex'),
		pagePath: asset(manifest, 'VueShell'),
		props: {},
		request
	});

export const server = new Elysia()
	.use(absolutejs)
	.get('/react', react)
	.get('/react/*', react)
	.get('/svelte', svelte)
	.get('/svelte/*', svelte)
	.get('/vue', vue)
	.get('/vue/*', vue)
	.get('/ng/*', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'NgShellIndex'),
			pagePath: asset(manifest, 'NgShell'),
			request
		})
	)
	.use(networking);
`,
	'svelte/pages/SvelteShell.svelte': `<script lang="ts">
	import { onMount } from 'svelte';
	import Link from '@absolutejs/absolute/svelte/router/Link.svelte';
	import Route from '@absolutejs/absolute/svelte/router/Route.svelte';
	import Router from '@absolutejs/absolute/svelte/router/Router.svelte';

	let { url }: { url?: string } = $props();
	onMount(() => Reflect.set(window, '__hydrated', true));
</script>

<Router {url}>
	<Link to="/svelte/inner" id="to-inner" prefetch="none">inner</Link>
	<Route path="/svelte">
		{#snippet content()}<p id="home-text">HOME</p>{/snippet}
	</Route>
	<Route path="/svelte/inner">
		{#snippet content()}<p id="inner-text">INNER</p>{/snippet}
	</Route>
</Router>
`,
	'vue/components/VueHome.vue': `<template><p id="home-text">HOME</p></template>
`,
	'vue/components/VueInner.vue': `<template><p id="inner-text">INNER</p></template>
`,
	'vue/pages/VueShell.vue': `<script setup lang="ts">
import { onMounted } from 'vue';

onMounted(() => Reflect.set(window, '__hydrated', true));
</script>

<script lang="ts">
import { defineRoutes } from '@absolutejs/absolute/vue';

export const routes = defineRoutes([
	{
		path: '/vue',
		component: () => import('../components/VueHome.vue').then((m) => m.default)
	},
	{
		path: '/vue/inner',
		component: () => import('../components/VueInner.vue').then((m) => m.default)
	}
]);
</script>

<template>
	<RouterLink id="to-inner" to="/vue/inner">inner</RouterLink>
	<RouterView />
</template>
`
};

/* Each shell: where it starts, and the routes it is written with. */
type Mode = 'direct' | 'proxied';
type Shell = { home: string; inner: string; name: string };
const SHELLS: Shell[] = [
	{ home: '/react', inner: '/react/inner', name: 'React' },
	{ home: '/vue', inner: '/vue/inner', name: 'Vue' },
	{ home: '/svelte', inner: '/svelte/inner', name: 'Svelte' },
	{ home: '/ng/', inner: '/ng/inner', name: 'Angular' }
];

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

/* Processes whose command line names the app folder: the server child
 * `absolute start` spawned. */
const killSurvivors = async (root: string) => {
	const pgrep = Bun.spawn(['pgrep', '-f', root], {
		stderr: 'ignore',
		stdout: 'pipe'
	});
	const output = await new Response(pgrep.stdout).text();
	output
		.split('\n')
		.map(Number)
		.filter(
			(pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid
		)
		.forEach((pid) => {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// already gone
			}
		});
};

/* A proxy that serves the app under the prefix and strips it before the
 * request arrives. Bodies pass through as they are: `fetch` would
 * decompress them and keep the `content-encoding` header. */
const startStrippingProxy = (appPort: number, port: number) =>
	Bun.serve({
		port,
		fetch: (request) => {
			const url = new URL(request.url);
			if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`))
				return new Response('the site at the root', { status: 404 });
			url.pathname = url.pathname.slice(BASE.length) || '/';
			url.port = String(appPort);

			return fetch(new Request(url, request), { decompress: false });
		}
	});

const startApp = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-router-base-path-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	const proc = Bun.spawn(
		['bun', CLI_ENTRY, 'start', 'server.ts', '--outdir', 'start-build'],
		{
			cwd: root,
			env: {
				...process.env,
				FORCE_COLOR: '0',
				NODE_ENV: 'production',
				PORT: String(port),
				TELEMETRY_OFF: '1'
			},
			stderr: 'inherit',
			stdout: 'ignore'
		}
	);
	const proxy = startStrippingProxy(port, await getAvailablePort());
	const stop = async () => {
		await proxy.stop(true);
		proc.kill();
		await proc.exited;
		await killSurvivors(root);
		await rm(root, { force: true, recursive: true });
	};
	const origins: Record<Mode, string> = {
		direct: `http://localhost:${port}`,
		proxied: `http://localhost:${proxy.port}`
	};

	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			const response = await fetch(`${origins.direct}${BASE}/react`);
			if (response.ok) return { origins, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute start did not serve ${BASE}/react`);
};

let app: Awaited<ReturnType<typeof startApp>> | undefined;

beforeAll(async () => {
	await ensureDistBuild();
	app = await startApp();
}, 600_000);

afterAll(async () => {
	await app?.stop();
}, 60_000);

const originOf = (mode: Mode) => {
	if (!app) throw new Error('app is not running');

	return app.origins[mode];
};

/* Page errors, and what each framework logs when hydration goes wrong. */
const watch = (page: Page) => {
	const problems: string[] = [];
	page.on('pageerror', (error) => problems.push(error.message));
	page.on('console', (message) => {
		const text = message.text();
		if (message.type() === 'error' || /hydrat/i.test(text))
			problems.push(text);
	});

	return problems;
};

const hydrated = (page: Page) =>
	page.waitForFunction(
		() => Reflect.get(window, '__hydrated') === true,
		undefined,
		{ timeout: 30_000 }
	);

describe.each(['direct', 'proxied'] as const)('basePath, %s', (mode) => {
	test.each(SHELLS)(
		'$name: a link inside the shell stays in the app, under the prefix',
		async ({ home, inner }) => {
			const session = await openPage(`${originOf(mode)}${BASE}${home}`, {
				waitUntil: 'load'
			});
			try {
				const { page } = session;
				const problems = watch(page);
				await page.reload({ waitUntil: 'load' });
				await hydrated(page);
				await page.waitForSelector('#home-text', { timeout: 15_000 });
				expect(await page.getAttribute('#to-inner', 'href')).toBe(
					`${BASE}${inner}`
				);
				await page.evaluate(() =>
					Reflect.set(window, '__sameDocument', true)
				);

				await page.click('#to-inner');
				await page.waitForSelector('#inner-text', { timeout: 15_000 });

				expect(new URL(page.url()).pathname).toBe(`${BASE}${inner}`);
				// The router navigated: no document load in between.
				expect(
					await page.evaluate(() =>
						Reflect.get(window, '__sameDocument')
					)
				).toBe(true);
				expect(problems).toEqual([]);
			} finally {
				await session.close();
			}
		},
		300_000
	);

	test.each(SHELLS)(
		'$name: a sub-route loaded at its address renders on the server and hydrates',
		async ({ inner }) => {
			const address = `${originOf(mode)}${BASE}${inner}`;
			expect(await (await fetch(address)).text()).toContain(
				'id="inner-text"'
			);

			const session = await openPage(address, { waitUntil: 'load' });
			try {
				const { page } = session;
				const problems = watch(page);
				await page.reload({ waitUntil: 'load' });
				await hydrated(page);
				await page.waitForSelector('#inner-text', { timeout: 15_000 });

				expect(await page.locator('#home-text').count()).toBe(0);
				expect(problems).toEqual([]);
			} finally {
				await session.close();
			}
		},
		300_000
	);
});
