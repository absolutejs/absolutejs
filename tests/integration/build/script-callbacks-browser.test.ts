import type { Component as VueComponent } from 'vue';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import type { ComponentType } from 'react';
import type { Component as SvelteComponent } from 'svelte';
import { build } from '../../../src/core/build';
import { setCurrentIslandManifest } from '../../../src/core/islandPageContext';
import { runWithAbsoluteRequest } from '../../../src/core/requestContext';
import { handleReactPageRequest } from '../../../src/react/pageHandler';
import { handleSveltePageRequest } from '../../../src/svelte/pageHandler';
import { handleVuePageRequest } from '../../../src/vue/pageHandler';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { unservedPath } from '../../helpers/unservedPath';

/* `<Script>` callbacks: `onLoad` once the script has loaded, `onReady`
 * then and on every later mount, `onError` when it fails (Vue: the
 * `load`/`ready`/`error` events). Each page is server rendered and
 * hydrated, and loads one script that counts its runs and one that 404s.
 * Angular's `<absolute-script>` is tested through `absolute start`
 * (ssr/angular-script-callbacks-browser.test.ts), as every Angular server
 * render is. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const fixtureRoot = join(
	repoRoot,
	'.test-builds',
	`script-callbacks-${process.pid}`
);
const source = (path: string) =>
	resolve(repoRoot, 'src', path).replace(/\\/g, '/');

const REACT_PAGE = `import { useState } from 'react';
import { Script } from '${source('react/components/Script')}';

const push = (event: string) => {
	const events: string[] = Reflect.get(window, '__events') ?? [];
	events.push(event);
	Reflect.set(window, '__events', events);
};

export const ScriptReact = () => {
	const [again, setAgain] = useState(false);

	return (
		<html lang="en">
			<head>
				<title>React Script</title>
			</head>
			<body>
				<main id="react-page">
					<Script
						onLoad={() => push('load')}
						onReady={() => push('ready')}
						src="/widget.js"
					/>
					<Script onError={() => push('error')} src="/broken.js" />
					{again && (
						<Script
							onLoad={() => push('load-again')}
							onReady={() => push('ready-again')}
							src="/widget.js"
						/>
					)}
					<button id="react-again" onClick={() => setAgain(true)} type="button">
						again
					</button>
				</main>
			</body>
		</html>
	);
};
`;

const SVELTE_PAGE = `<script lang="ts">
	import Script from '${source('svelte/components/Script.svelte')}';

	const push = (event: string) => {
		const events: string[] = Reflect.get(window, '__events') ?? [];
		events.push(event);
		Reflect.set(window, '__events', events);
	};
</script>

<svelte:head><title>Svelte Script</title></svelte:head>

<main id="svelte-page">
	<Script src="/widget.js" onLoad={() => push('load')} onReady={() => push('ready')} />
	<Script src="/broken.js" onError={() => push('error')} />
</main>
`;

const VUE_PAGE = `<script setup lang="ts">
import { Script } from '${source('vue/components/Script')}';

const push = (event: string) => {
	const events: string[] = Reflect.get(window, '__events') ?? [];
	events.push(event);
	Reflect.set(window, '__events', events);
};
</script>

<template>
	<main id="vue-page">
		<Script src="/widget.js" @load="push('load')" @ready="push('ready')" />
		<Script src="/broken.js" @error="push('error')" />
	</main>
</template>
`;

type ReactPage = ComponentType;
type Served = { baseUrl: string; stop: () => void };

let app: Served | undefined;

const isReactPage = (value: unknown): value is ReactPage =>
	typeof value === 'function';

const WIDGET = 'window.__widget = (window.__widget || 0) + 1;';

const createApp = (
	buildDir: string,
	manifest: Record<string, string>,
	ReactComponent: ReactPage
) => {
	const renderPage = (request: Request) => {
		const { pathname } = new URL(request.url);
		setCurrentIslandManifest(manifest, buildDir);
		if (pathname === '/react')
			return handleReactPageRequest({
				index: manifest.ScriptReactIndex ?? '',
				Page: ReactComponent,
				request
			});
		if (pathname === '/svelte')
			return handleSveltePageRequest<SvelteComponent>({
				indexPath: manifest.ScriptSvelteIndex ?? '',
				pagePath: manifest.ScriptSvelte ?? '',
				request
			});
		if (pathname === '/vue')
			return handleVuePageRequest<VueComponent>({
				headTag: '<head><title>Vue Script</title></head>',
				indexPath: manifest.ScriptVueIndex ?? '',
				pagePath: manifest.ScriptVue ?? '',
				props: {},
				request
			});

		return unservedPath(pathname);
	};

	return async (request: Request) => {
		const { pathname } = new URL(request.url);
		if (pathname === '/widget.js')
			return new Response(WIDGET, {
				headers: { 'Content-Type': 'text/javascript' }
			});
		/* In the request's store, as the absolutejs plugin runs every
		 * request: it is where a page records that it will hydrate. */
		if (extname(pathname) === '')
			return runWithAbsoluteRequest(request, () => renderPage(request));
		const filePath = join(buildDir, pathname);
		if (!existsSync(filePath)) return new Response(null, { status: 404 });

		return new Response(Bun.file(filePath), {
			headers: {
				'Content-Type': filePath.endsWith('.css')
					? 'text/css; charset=utf-8'
					: 'text/javascript; charset=utf-8'
			}
		});
	};
};

beforeAll(async () => {
	await ensureDistBuild();
	const write = async (path: string, content: string) => {
		await mkdir(join(fixtureRoot, path, '..'), { recursive: true });
		await writeFile(join(fixtureRoot, path), content);
	};
	await write('react/pages/ScriptReact.tsx', REACT_PAGE);
	await write('svelte/pages/ScriptSvelte.svelte', SVELTE_PAGE);
	await write('vue/pages/ScriptVue.vue', VUE_PAGE);

	const rel = (path: string) =>
		relative(process.cwd(), join(fixtureRoot, path));
	const result = await build({
		buildDirectory: rel('build'),
		mode: 'production',
		options: { throwOnError: true },
		reactDirectory: rel('react'),
		svelteDirectory: rel('svelte'),
		vueDirectory: rel('vue')
	});
	const pageModule: unknown = await import(
		join(fixtureRoot, 'react', 'pages', 'ScriptReact.tsx')
	);
	const ReactComponent: unknown =
		typeof pageModule === 'object' && pageModule !== null
			? Reflect.get(pageModule, 'ScriptReact')
			: undefined;
	if (!isReactPage(ReactComponent))
		throw new Error('ScriptReact did not load');

	const server = Bun.serve({
		fetch: createApp(
			join(fixtureRoot, 'build'),
			result?.manifest ?? {},
			ReactComponent
		),
		port: 0
	});
	app = {
		baseUrl: `http://localhost:${server.port}`,
		stop: () => server.stop(true)
	};
}, 240_000);

afterAll(async () => {
	app?.stop();
	await rm(fixtureRoot, { force: true, recursive: true });
});

const urlOf = (path: string) => {
	if (!app) throw new Error('fixture app is not running');

	return `${app.baseUrl}${path}`;
};

describe.each(['react', 'svelte', 'vue'] as const)(
	'<Script> on a %s page',
	(framework) => {
		test('tells the page its script loaded, then that it is ready, and that the broken one failed', async () => {
			const pageErrors: string[] = [];
			const session = await openPage(urlOf(`/${framework}`), {
				waitUntil: 'load',
				onPage: (page) =>
					page.on('pageerror', (error) =>
						pageErrors.push(error.message)
					)
			});
			try {
				const { page } = session;
				await page.waitForFunction(
					() => {
						const events: unknown = Reflect.get(window, '__events');

						return Array.isArray(events) && events.length >= 3;
					},
					undefined,
					{ timeout: 30_000 }
				);
				const state = await page.evaluate(() => ({
					events: [...(Reflect.get(window, '__events') ?? [])].sort(),
					widget: Reflect.get(window, '__widget')
				}));
				expect(state).toEqual({
					events: ['error', 'load', 'ready'],
					widget: 1
				});
				expect(pageErrors).toEqual([]);
			} finally {
				await session.close();
			}
		}, 60_000);
	}
);

describe('<Script> mounted again for a script that has loaded', () => {
	test('is told it is ready, and the script does not run again', async () => {
		const session = await openPage(urlOf('/react'), { waitUntil: 'load' });
		try {
			const { page } = session;
			await page.waitForFunction(
				() => (Reflect.get(window, '__events') ?? []).length >= 3,
				undefined,
				{ timeout: 30_000 }
			);
			await page.click('#react-again');
			await page.waitForFunction(() =>
				(Reflect.get(window, '__events') ?? []).includes('ready-again')
			);
			const state = await page.evaluate(() => ({
				events: Reflect.get(window, '__events'),
				widget: Reflect.get(window, '__widget')
			}));
			expect(state.events).not.toContain('load-again');
			expect(state.widget).toBe(1);
		} finally {
			await session.close();
		}
	}, 60_000);
});
