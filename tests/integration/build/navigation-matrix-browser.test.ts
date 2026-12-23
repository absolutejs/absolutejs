import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* The cross-framework navigation matrix, every pair (navigation plan
 * phase 3, row 2.4): one app with a React, Svelte, Vue, Angular, HTML and
 * HTMX page, each linking to the other five, and one browser session
 * that walks all 30 directed transitions. On every arrival:
 *
 *   - the navigation was a swap (the document is the one the walk
 *     started in);
 *   - only the arriving page's app is alive: each framework page counts
 *     itself in on mount and out on teardown, so a page left mounted, or
 *     never mounted, shows here;
 *   - the page responds: a framework page's counter, the HTML page's own
 *     inline script, the HTMX page's `hx-get`.
 *
 * The walk starts on the React page, which installs the layer
 * (`navigation: true`). A second test opens each static page first: with
 * `navigation: true` the build gives it a script tag for the layer
 * (build/navigationAutoEnable.ts), so leaving it is a swap too, and
 * coming back to it does not load that script again.
 *
 * Built against dist/, as an app gets the package. Runs `absolute start`,
 * or `absolute dev` with NAVIGATION_MATRIX_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.NAVIGATION_MATRIX_MODE === 'dev' ? 'dev' : 'start';
// Apart by more than one: `absolute start` pre-renders on the next port.
const PORT = MODE === 'dev' ? 4744 : 4740;

const KINDS = ['react', 'svelte', 'vue', 'angular', 'html', 'htmx'] as const;
type Kind = (typeof KINDS)[number];
const FRAMEWORKS: readonly Kind[] = ['react', 'svelte', 'vue', 'angular'];

/* Each framework page counts itself in `window.__live` while mounted. */
const LIVE_HELPERS = `const liveCounts = () => {
	const existing: unknown = Reflect.get(window, '__live');
	if (typeof existing === 'object' && existing !== null) return existing as Record<string, number>;
	const created: Record<string, number> = {};
	Reflect.set(window, '__live', created);

	return created;
};
const enter = (kind: string) => {
	const counts = liveCounts();
	counts[kind] = (counts[kind] ?? 0) + 1;
};
const leave = (kind: string) => {
	const counts = liveCounts();
	counts[kind] = (counts[kind] ?? 0) - 1;
	if (counts[kind] === 0) delete counts[kind];
};`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html',
	htmxDirectory: './src/frontend/htmx',
	navigation: true,
	reactDirectory: './src/frontend/react',
	svelteDirectory: './src/frontend/svelte',
	vueDirectory: './src/frontend/vue'
});
`,
	'package.json': JSON.stringify({
		name: 'navigation-matrix-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, handleHTMLPageRequest, handleHTMXPageRequest, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { MatrixReact } from './src/frontend/react/pages/MatrixReact';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/react', () => handleReactPageRequest({ index: asset(manifest, 'MatrixReactIndex'), Page: MatrixReact, props: {} }))
	.get('/svelte', ({ request }) => handleSveltePageRequest({ indexPath: asset(manifest, 'MatrixSvelteIndex'), pagePath: asset(manifest, 'MatrixSvelte'), props: {}, request }))
	.get('/vue', ({ request }) => handleVuePageRequest({ indexPath: asset(manifest, 'MatrixVueIndex'), pagePath: asset(manifest, 'MatrixVue'), props: {}, request }))
	.get('/angular', ({ request }) => handleAngularPageRequest({ indexPath: asset(manifest, 'MatrixAngularIndex'), pagePath: asset(manifest, 'MatrixAngular'), request }))
	.get('/html', () => handleHTMLPageRequest(asset(manifest, 'MatrixHtml')))
	.get('/htmx', () => handleHTMXPageRequest(asset(manifest, 'MatrixHtmx')))
	.get('/fragment', () => new Response('<span id="hx-loaded">loaded</span>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
	.get('/ready', async () => {
		await Bun.sleep(1);

		return 'ready';
	})
	.use(networking);
`,
	'src/frontend/angular/pages/matrix-angular.ts': `import { Component, inject, PLATFORM_ID, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

${LIVE_HELPERS}

@Component({
	selector: 'matrix-angular',
	standalone: true,
	template: \`
		<div id="page-angular">
			<button id="count-angular" type="button" (click)="count.set(count() + 1)">COUNT {{ count() }}</button>
			__LINKS_ANGULAR__
		</div>
	\`
})
export class MatrixAngular {
	private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
	readonly count = signal(0);

	ngOnInit() {
		if (this.browser) enter('angular');
	}

	ngOnDestroy() {
		if (this.browser) leave('angular');
	}
}
`,
	/* No framework: its inline script is what makes the button respond,
	 * so a swap that did not run the page's scripts shows. */
	'src/frontend/html/pages/MatrixHtml.html': `<!doctype html>
<html lang="en">
<head>
	<title>html page</title>
</head>
<body>
	<div id="page-html">
		<button id="count-html" type="button">COUNT 0</button>
		__LINKS_HTML__
	</div>
	<script>
		document.getElementById('count-html').addEventListener('click', (event) => {
			event.currentTarget.textContent = 'COUNT 1';
		});
	</script>
</body>
</html>
`,
	'src/frontend/htmx/pages/MatrixHtmx.html': `<!doctype html>
<html lang="en">
<head>
	<title>htmx page</title>
	<script src="/htmx/htmx.min.js"></script>
</head>
<body>
	<div id="page-htmx">
		<button id="count-htmx" type="button" hx-get="/fragment" hx-target="#hx-out" hx-swap="innerHTML">load</button>
		<output id="hx-out">empty</output>
		__LINKS_HTMX__
	</div>
</body>
</html>
`,
	'src/frontend/react/pages/MatrixReact.tsx': `import { useEffect, useState } from 'react';

${LIVE_HELPERS}

export function MatrixReact() {
	const [count, setCount] = useState(0);
	useEffect(() => {
		enter('react');

		return () => leave('react');
	}, []);

	return (
		<html lang="en">
			<head>
				<title>react page</title>
			</head>
			<body>
				<div id="page-react">
					<button id="count-react" type="button" onClick={() => setCount(count + 1)}>COUNT {count}</button>
					__LINKS_REACT__
				</div>
			</body>
		</html>
	);
}
`,
	'src/frontend/svelte/pages/MatrixSvelte.svelte': `<script lang="ts">
	import { onDestroy, onMount } from 'svelte';

	${LIVE_HELPERS.replaceAll('\n', '\n\t')}

	let count = $state(0);
	onMount(() => enter('svelte'));
	// onDestroy runs on the server too, as the render closes.
	onDestroy(() => {
		if (typeof window !== 'undefined') leave('svelte');
	});
</script>

<svelte:head><title>svelte page</title></svelte:head>
<div id="page-svelte">
	<button id="count-svelte" type="button" onclick={() => (count += 1)}>COUNT {count}</button>
	__LINKS_SVELTE__
</div>
`,
	'src/frontend/vue/pages/MatrixVue.vue': `<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

${LIVE_HELPERS}

const count = ref(0);
onMounted(() => enter('vue'));
onUnmounted(() => leave('vue'));
</script>

<template>
	<div id="page-vue">
		<button id="count-vue" type="button" @click="count += 1">COUNT {{ count }}</button>
		__LINKS_VUE__
	</div>
</template>
`
};

const linksFor = (kind: Kind, indent: string) =>
	KINDS.filter((other) => other !== kind)
		.map((other) => `<a href="/${other}" id="to-${other}">${other}</a>`)
		.join(`\n${indent}`);

for (const [path, contents] of Object.entries(FILES)) {
	FILES[path] = KINDS.reduce(
		(text, kind) =>
			text.replace(
				`__LINKS_${kind.toUpperCase()}__`,
				linksFor(kind, '\t\t\t')
			),
		contents
	);
}

/* Every directed pair once, as one walk from React (Hierholzer's
 * algorithm over the complete directed graph). */
const walkEveryPair = () => {
	const unused = new Map<Kind, Kind[]>(
		KINDS.map((kind) => [kind, KINDS.filter((other) => other !== kind)])
	);
	const stack: Kind[] = ['react'];
	const circuit: Kind[] = [];
	while (stack.length > 0) {
		const top = stack[stack.length - 1];
		const next = top === undefined ? undefined : unused.get(top)?.pop();
		if (next === undefined) {
			const done = stack.pop();
			if (done !== undefined) circuit.push(done);
		} else stack.push(next);
	}

	return circuit.reverse();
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

const collect = async (stream: ReadableStream<Uint8Array>) => {
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		const text = decoder.decode(chunk);
		process.stdout.write(text);
	}
};

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error(`${MODE} server did not start`);
	const up = await fetch(url('/ready'))
		.then(async (response) => {
			const body = await response.text();

			return response.ok && body === 'ready';
		})
		.catch(() => false);
	if (up) return;
	await Bun.sleep(250);
	await waitForServer(attempt + 1);
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-navigation-matrix-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	/* An app ships its own htmx: the build copies `htmx*.min.js` from the
	 * htmx directory to `/htmx/htmx.min.js`. */
	await copyFile(
		join(repoRoot, 'src', 'cli', 'htmx', 'htmx.min.js'),
		join(root, 'src', 'frontend', 'htmx', 'htmx.2.0.11.min.js')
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
		stderr: 'pipe',
		stdout: 'pipe'
	});
	if (server.stdout instanceof ReadableStream) void collect(server.stdout);
	if (server.stderr instanceof ReadableStream) void collect(server.stderr);
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const pageOf = (kind: Kind) => `#page-${kind}`;

describe(`cross-framework navigation, every pair (${MODE})`, () => {
	test('all 30 directed transitions swap in place, tear down and respond', async () => {
		const walk = walkEveryPair();
		expect(walk.length).toBe(31);
		const messages: string[] = [];
		const session = await openPage(url('/react'), {
			consoleLog: (message) => messages.push(message)
		});
		const failures: string[] = [];
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await page.waitForFunction(
				() => Reflect.get(window, '__live')?.react === 1,
				undefined,
				{ timeout: 15_000 }
			);
			await page.evaluate(() => {
				Reflect.set(document, '__matrixMark', true);
			});

			for (let index = 1; index < walk.length; index += 1) {
				const from = walk[index - 1];
				const to = walk[index];
				if (from === undefined || to === undefined) continue;
				const step = `${from} → ${to}`;
				await page.click(`#to-${to}`);
				const arrived = await page
					.waitForSelector(pageOf(to), { timeout: 15_000 })
					.then(() => true)
					.catch(() => false);
				if (!arrived) {
					failures.push(`${step}: never arrived`);
					break;
				}
				const expectedLive = FRAMEWORKS.includes(to) ? { [to]: 1 } : {};
				const settled = await page
					.waitForFunction(
						(expected) =>
							JSON.stringify(
								Reflect.get(window, '__live') ?? {}
							) === JSON.stringify(expected),
						expectedLive,
						{ timeout: 15_000 }
					)
					.then(() => true)
					.catch(() => false);
				const state = await page.evaluate(() => ({
					live: Reflect.get(window, '__live') ?? {},
					same: Reflect.get(document, '__matrixMark') === true
				}));
				if (!state.same) {
					failures.push(`${step}: loaded a new document`);
					await page.evaluate(() => {
						Reflect.set(document, '__matrixMark', true);
					});
				}
				if (!settled)
					failures.push(
						`${step}: live apps ${JSON.stringify(state.live)}, expected ${JSON.stringify(expectedLive)}`
					);
				await page.click(`#count-${to}`);
				const responded = await page
					.waitForFunction(
						(kind) =>
							kind === 'htmx'
								? document.querySelector('#hx-loaded') !== null
								: document
										.querySelector(`#count-${kind}`)
										?.textContent?.trim() === 'COUNT 1',
						to,
						{ timeout: 10_000 }
					)
					.then(() => true)
					.catch(() => false);
				if (!responded) failures.push(`${step}: page did not respond`);
			}
		} finally {
			await session.close();
		}

		expect({
			/* Angular's dev-mode hydration summary is information, and its
			 * counts add up across visits (a window-wide dev counter). */
			errors: messages.filter(
				(message) =>
					/pageerror|error|NG0|hydrat/i.test(message) &&
					!message.startsWith('Angular hydrated ')
			),
			failures
		}).toEqual({ errors: [], failures: [] });
	}, 240_000);

	for (const kind of ['html', 'htmx'] as const) {
		test(`a ${kind} page opened first installs the layer and is swapped back in without it running again`, async () => {
			const messages: string[] = [];
			const session = await openPage(url(`/${kind}`), {
				consoleLog: (message) => messages.push(message)
			});
			try {
				const { page } = session;
				page.on('pageerror', (error) =>
					messages.push(`pageerror: ${error.message}`)
				);
				await page.waitForFunction(
					() =>
						Reflect.get(
							globalThis,
							Symbol.for('absolutejs.navigation')
						) !== undefined,
					undefined,
					{ timeout: 15_000 }
				);
				const scriptLoads: string[] = [];
				page.on('request', (request) => {
					if (request.url().includes('/__absolute/navigation.js'))
						scriptLoads.push(request.url());
				});
				await page.evaluate(() => {
					Reflect.set(document, '__matrixMark', true);
				});
				await page.click('#to-react');
				await page.waitForFunction(
					() => Reflect.get(window, '__live')?.react === 1,
					undefined,
					{ timeout: 15_000 }
				);
				await page.click(`#to-${kind}`);
				await page.waitForSelector(pageOf(kind), { timeout: 15_000 });
				await page.click(`#count-${kind}`);
				const responded = await page
					.waitForFunction(
						(name) =>
							name === 'htmx'
								? document.querySelector('#hx-loaded') !== null
								: document
										.querySelector(`#count-${name}`)
										?.textContent?.trim() === 'COUNT 1',
						kind,
						{ timeout: 10_000 }
					)
					.then(() => true)
					.catch(() => false);
				const state = await page.evaluate(() => ({
					live: Reflect.get(window, '__live') ?? {},
					same: Reflect.get(document, '__matrixMark') === true,
					tags: document.querySelectorAll(
						'script[data-absolute-navigation-layer]'
					).length
				}));

				expect({ ...state, responded, scriptLoads }).toEqual({
					live: {},
					responded: true,
					same: true,
					scriptLoads: [],
					tags: 1
				});
			} finally {
				await session.close();
			}
			expect(
				messages.filter((message) =>
					/pageerror|error|NG0|hydrat/i.test(message)
				)
			).toEqual([]);
		}, 60_000);
	}
});
