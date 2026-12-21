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

/* Deferred islands (docs/DEFERRED_ISLANDS_PLAN.md), end to end.
 *
 * - `/`: a React page rendered per request streams the island behind its
 *   fallback in the same response.
 * - `/captured`: the same page, pre-rendered under `absolute start`, holds
 *   the fallback and a token, and the browser fetches the island from
 *   `/__absolute/islands`. Under `absolute dev` nothing is pre-rendered
 *   and it streams like `/`.
 * - `/html`: an HTML page's `<absolute-island defer>`, always fetched.
 * - `/svelte`, `/vue`: a Svelte and a Vue page's `<Island defer>`, always
 *   fetched too: only React pages stream the island.
 * - `/forecast`, `/forecast-captured`, `/forecast-html`: a deferred Vue
 *   island that loads with `useServerData`, streamed, pre-rendered and on
 *   an HTML page. Its results travel with the island (a script before it
 *   when streamed, `data` on the endpoint's line when fetched), so it
 *   hydrates with them and the browser never calls the fetcher.
 * - `/card`, `/card-captured`, `/card-html`, `/card-svelte`, `/card-vue`:
 *   a deferred island with slot content, streamed, pre-rendered, and on an
 *   HTML, a Svelte and a Vue page. The content is
 *   the page's (a React page's context reaches it) and ends up in the
 *   island's slot once the island arrives; without JavaScript it is in
 *   the page as written.
 * - Each of them reached by a soft navigation from `/start`
 *   (`navigation: true`): the incoming page's loader runs as the layer
 *   recreates its scripts, and the island arrives in the same document.
 *
 * Each under secureHeaders(), so the loader has to carry the nonce; the
 * island has to hydrate and keep working, and the React page as well.
 *
 * Runs `absolute start`, or `absolute dev` with DEFERRED_ISLANDS_MODE=dev,
 * against this checkout's sources (a stand-in package in node_modules). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const MODE = process.env.DEFERRED_ISLANDS_MODE === 'dev' ? 'dev' : 'start';
// Apart by more than one: `absolute start` pre-renders on the next port.
const PORT = MODE === 'dev' ? 4695 : 4690;

const SHOWCASE = `import { useState } from 'react';
import { Island } from '@absolutejs/absolute/react';

const PageCounter = () => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="page-counter" onClick={() => setClicks(clicks + 1)} type="button">PAGE {clicks}</button>;
};

export const Showcase = () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Deferred islands</title>
		</head>
		<body>
			<PageCounter />
			<Island
				component="Greeting"
				defer
				fallback={<p data-testid="wait">WAITING</p>}
				framework="react"
				props={{ name: 'Ada' }}
			/>
			<p data-testid="after">AFTER</p>
		</body>
	</html>
);
`;

const HTML_PAGE = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Deferred HTML</title>
	</head>
	<body>
		<absolute-island defer framework="react" component="Greeting" props='{"name":"Html"}'>
			<p data-testid="wait">WAITING</p>
		</absolute-island>
		<p data-testid="after">AFTER</p>
	</body>
</html>
`;

const SVELTE_PAGE = `<script lang="ts">
	let clicks = $state(0);
</script>

<button data-testid="page-counter" onclick={() => (clicks += 1)} type="button">PAGE {clicks}</button>
<Island framework="react" component="Greeting" props={{ name: 'Svelte' }} defer>
	{#snippet fallback()}<p data-testid="wait">WAITING</p>{/snippet}
</Island>
<p data-testid="after">AFTER</p>
`;

const VUE_PAGE = `<script setup lang="ts">
import { ref } from 'vue';
import { Island } from '@absolutejs/absolute/vue';

const clicks = ref(0);
</script>

<template>
	<main>
		<button data-testid="page-counter" type="button" @click="clicks++">PAGE {{ clicks }}</button>
		<Island framework="react" component="Greeting" :props="{ name: 'Vue' }" defer>
			<template #fallback><p data-testid="wait">WAITING</p></template>
		</Island>
		<p data-testid="after">AFTER</p>
	</main>
</template>
`;

const FORECAST_PAGE = `import { Island } from '@absolutejs/absolute/react';

export const ForecastPage = () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Forecast</title>
		</head>
		<body>
			<Island
				component="Forecast"
				defer
				fallback={<p data-testid="forecast-wait">WAITING</p>}
				framework="vue"
				props={{}}
			/>
		</body>
	</html>
);
`;

const FORECAST_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Forecast HTML</title>
	</head>
	<body>
		<absolute-island defer framework="vue" component="Forecast" props='{}'>
			<p data-testid="forecast-wait">WAITING</p>
		</absolute-island>
	</body>
</html>
`;

/* The fetcher marks the browser when it runs there: it must not, since
 * the server's result travels with the island. */
const FORECAST_ISLAND = `<script setup lang="ts">
import { ref } from 'vue';
import { useServerData } from '@absolutejs/absolute/vue';

const { data, pending } = useServerData('forecast', async () => {
	if (typeof window !== 'undefined') Reflect.set(window, '__forecastFetched', true);

	return { sky: 'SUNNY' };
});
const clicks = ref(0);
</script>

<template>
	<button data-testid="forecast" type="button" @click="clicks++">{{ pending ? 'PENDING' : data?.sky }} {{ clicks }}</button>
</template>
`;

const CARD_PAGE = `import { createContext, useContext } from 'react';
import { Island } from '@absolutejs/absolute/react';

const Source = createContext('NOT FROM PAGE');

const Body = () => <p data-testid="card-body">{\`SLOT \${useContext(Source)}\`}</p>;

export const CardPage = () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Card</title>
		</head>
		<body>
			<Source.Provider value="FROM PAGE">
				<Island
					component="Card"
					defer
					fallback={<p data-testid="card-wait">WAITING</p>}
					framework="react"
					props={{}}
					slots={{ body: <Body /> }}
				/>
			</Source.Provider>
		</body>
	</html>
);
`;

const CARD_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Card HTML</title>
	</head>
	<body>
		<absolute-island defer framework="react" component="Card" props='{}'>
			<p data-testid="card-wait">WAITING</p>
			<absolute-slot name="body"><p data-testid="card-body">SLOT FROM PAGE</p></absolute-slot>
		</absolute-island>
	</body>
</html>
`;

const CARD_SVELTE = `<script lang="ts">
	const source = 'FROM PAGE';
</script>

<Island framework="react" component="Card" props={{}} defer>
	{#snippet fallback()}<p data-testid="card-wait">WAITING</p>{/snippet}
	{#snippet body()}<p data-testid="card-body">SLOT {source}</p>{/snippet}
</Island>
`;

const CARD_VUE = `<script setup lang="ts">
import { Island } from '@absolutejs/absolute/vue';

const source = 'FROM PAGE';
</script>

<template>
	<main>
		<Island framework="react" component="Card" :props="{}" defer>
			<template #fallback><p data-testid="card-wait">WAITING</p></template>
			<template #body><p data-testid="card-body">SLOT {{ source }}</p></template>
		</Island>
	</main>
</template>
`;

const CARD_ISLAND = `import { useState } from 'react';
import { IslandSlot } from '@absolutejs/absolute/react';

export const Card = () => {
	const [clicks, setClicks] = useState(0);

	return (
		<section>
			<button data-testid="card" onClick={() => setClicks(clicks + 1)} type="button">{\`CARD \${clicks}\`}</button>
			<IslandSlot name="body" />
		</section>
	);
};
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html',
	islands: { registry: './src/islands/registry.ts' },
	navigation: true,
	reactDirectory: './src/frontend/react',
	static: { routes: ['/captured', '/card-captured', '/forecast-captured'] },
	svelteDirectory: './src/frontend/svelte',
	vueDirectory: './src/frontend/vue'
});
`,
	'package.json': JSON.stringify({
		name: 'deferred-islands-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, handleHTMLPageRequest, networking, prepare, secureHeaders } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { CardPage } from './src/frontend/react/pages/CardPage';
import { ForecastPage } from './src/frontend/react/pages/ForecastPage';
import { Showcase } from './src/frontend/react/pages/Showcase';
import { Start } from './src/frontend/react/pages/Start';

const { absolutejs, manifest } = await prepare();
const page = () =>
	handleReactPageRequest({ index: asset(manifest, 'ShowcaseIndex'), Page: Showcase });
const card = () =>
	handleReactPageRequest({ index: asset(manifest, 'CardPageIndex'), Page: CardPage });
const forecast = () =>
	handleReactPageRequest({ index: asset(manifest, 'ForecastPageIndex'), Page: ForecastPage });

export const server = new Elysia()
	.use(secureHeaders())
	.use(absolutejs)
	.get('/', page)
	.get('/captured', page)
	.get('/card', card)
	.get('/card-captured', card)
	.get('/card-html', () => handleHTMLPageRequest(asset(manifest, 'CardHtml')))
	.get('/card-svelte', () =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'CardSvelteIndex'),
			pagePath: asset(manifest, 'CardSvelte')
		})
	)
	.get('/card-vue', () =>
		handleVuePageRequest({
			indexPath: asset(manifest, 'CardVueIndex'),
			pagePath: asset(manifest, 'CardVue')
		})
	)
	.get('/forecast', forecast)
	.get('/forecast-captured', forecast)
	.get('/forecast-html', () => handleHTMLPageRequest(asset(manifest, 'ForecastHtml')))
	.get('/html', () => handleHTMLPageRequest(asset(manifest, 'DeferPage')))
	.get('/start', () =>
		handleReactPageRequest({ index: asset(manifest, 'StartIndex'), Page: Start })
	)
	.get('/svelte', () =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'DeferSvelteIndex'),
			pagePath: asset(manifest, 'DeferSvelte')
		})
	)
	.get('/vue', () =>
		handleVuePageRequest({
			indexPath: asset(manifest, 'DeferVueIndex'),
			pagePath: asset(manifest, 'DeferVue')
		})
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/html/pages/CardHtml.html': CARD_HTML,
	'src/frontend/html/pages/DeferPage.html': HTML_PAGE,
	'src/frontend/html/pages/ForecastHtml.html': FORECAST_HTML,
	'src/frontend/react/pages/CardPage.tsx': CARD_PAGE,
	'src/frontend/react/pages/ForecastPage.tsx': FORECAST_PAGE,
	'src/frontend/react/pages/Showcase.tsx': SHOWCASE,
	'src/frontend/react/pages/Start.tsx': `export const Start = () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Start</title>
		</head>
		<body>
			<a data-testid="to-/" href="/">react</a>
			<a data-testid="to-/captured" href="/captured">captured</a>
			<a data-testid="to-/html" href="/html">html</a>
			<a data-testid="to-/svelte" href="/svelte">svelte</a>
			<a data-testid="to-/vue" href="/vue">vue</a>
		</body>
	</html>
);
`,
	'src/frontend/svelte/pages/CardSvelte.svelte': CARD_SVELTE,
	'src/frontend/svelte/pages/DeferSvelte.svelte': SVELTE_PAGE,
	'src/frontend/vue/pages/CardVue.vue': CARD_VUE,
	'src/frontend/vue/pages/DeferVue.vue': VUE_PAGE,
	'src/islands/Card.tsx': CARD_ISLAND,
	'src/islands/Forecast.vue': FORECAST_ISLAND,
	'src/islands/Greeting.tsx': `import { useState } from 'react';

export const Greeting = ({ name }: { name: string }) => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="greeting" onClick={() => setClicks(clicks + 1)} type="button">{\`HELLO \${name} \${clicks}\`}</button>;
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Card } from './Card';
import Forecast from './Forecast.vue';
import { Greeting } from './Greeting';

export const islandRegistry = defineIslandRegistry({ react: { Card, Greeting }, vue: { Forecast } });
`,
	'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } })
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
	'./client/navigation': './src/client/navigation.ts',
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
		// package (dev/buildHMRClient.ts), and the modules a dev Svelte or
		// Vue page index imports: they ship as TypeScript.
		symlink(join(repoRoot, 'src'), join(pkg, 'dist')),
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
	root = await mkdtemp(join(tmpdir(), 'absolute-deferred-islands-'));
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

const TOKEN = /data-absolute-defer-token="([^"]+)"/;

const askFor = (tokens: string[], headers: Record<string, string> = {}) =>
	fetch(url('/__absolute/islands'), {
		body: JSON.stringify({ tokens }),
		headers: {
			'content-type': 'application/json',
			'sec-fetch-site': 'same-origin',
			...headers
		},
		method: 'POST'
	});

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
			() =>
				document.querySelector(
					'[data-component="Greeting"][data-island="true"][data-hydrated="true"]'
				) !== null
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

const clickGreeting = async (page: Page, name: string) => {
	expect(await page.getByTestId('wait').count()).toBe(0);
	await page.getByTestId('greeting').click();
	await page.waitForFunction(
		(expected) =>
			document.querySelector('[data-testid="greeting"]')?.textContent ===
			expected,
		`HELLO ${name} 1`
	);
};

describe(`deferred islands (${MODE})`, () => {
	test('a page rendered per request streams the island in the same response', async () => {
		const html = await (await fetch(url('/'))).text();

		expect(html).toContain('data-absolute-defer=');
		expect(html).toContain('data-component="Greeting"');
		expect(html).toContain('HELLO Ada 0');
		expect(html).not.toContain('data-absolute-defer-token');
	});

	if (MODE === 'start')
		test('a pre-rendered page holds the fallback and a token instead', async () => {
			const html = await (await fetch(url('/captured'))).text();

			expect(html).toContain('WAITING');
			expect(html).not.toContain('HELLO Ada');
			expect(html).toMatch(TOKEN);
		});

	test('an HTML page holds the fallback and a token', async () => {
		const html = await (await fetch(url('/html'))).text();

		expect(html).toContain('WAITING');
		expect(html).not.toContain('HELLO Html');
		expect(html).toMatch(TOKEN);
		// The page links the island's runtime though no island is in it yet.
		expect(html).toContain('__ABSOLUTE_MANIFEST__');
	});

	[
		{ name: 'Svelte', path: '/svelte' },
		{ name: 'Vue', path: '/vue' }
	].forEach(({ name, path }) => {
		test(`${path}: the page holds the fallback and a token`, async () => {
			const html = await (await fetch(url(path))).text();

			expect(html).toContain('WAITING');
			expect(html).not.toContain(`HELLO ${name}`);
			expect(html).toMatch(TOKEN);
			expect(html).toContain('PAGE 0');
		});
	});

	[
		{ name: 'Ada', path: '/' },
		{ name: 'Ada', path: '/captured' },
		{ name: 'Svelte', path: '/svelte' },
		{ name: 'Vue', path: '/vue' }
	].forEach(({ name, path }) => {
		test(`${path}: the island arrives, hydrates, and the page hydrates around it`, async () => {
			await onPage(path, async (page) => {
				await clickGreeting(page, name);
				await page.getByTestId('page-counter').click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="page-counter"]')
							?.textContent === 'PAGE 1'
				);
				expect(await page.getByTestId('after').count()).toBe(1);
			});
		}, 60_000);
	});

	[
		{ name: 'Ada', path: '/' },
		{ name: 'Ada', path: '/captured' },
		{ name: 'Html', path: '/html' },
		{ name: 'Svelte', path: '/svelte' },
		{ name: 'Vue', path: '/vue' }
	].forEach(({ name, path }) => {
		test(`a soft navigation to ${path} brings the island`, async () => {
			const messages: string[] = [];
			const session = await openPage(url('/start'), {
				consoleLog: (message) => messages.push(message)
			});
			try {
				const { page } = session;
				page.on('pageerror', (error) =>
					messages.push(`pageerror: ${error.message}`)
				);
				// The navigation layer is installed (client/navigation.ts).
				await page.waitForFunction(
					() =>
						Reflect.get(
							globalThis,
							Symbol.for('absolutejs.navigation')
						) !== undefined
				);
				await page.evaluate(() =>
					Reflect.set(window, '__sameDocument', true)
				);
				await page.getByTestId(`to-${path}`).click();
				await page.waitForFunction(
					() =>
						document.querySelector(
							'[data-component="Greeting"][data-island="true"][data-hydrated="true"]'
						) !== null
				);
				expect(
					await page.evaluate(() =>
						Reflect.get(window, '__sameDocument')
					)
				).toBe(true);
				// A streamed React page reveals its Suspense boundary on React's
				// batched schedule, which can land after the island hydrates in
				// the hidden segment; the fallback goes once the reveal runs.
				await page.getByTestId('wait').waitFor({ state: 'detached' });
				await clickGreeting(page, name);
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
		}, 60_000);
	});

	test('/html: the island arrives and hydrates', async () => {
		await onPage('/html', async (page) => {
			await clickGreeting(page, 'Html');
		});
	}, 60_000);

	test('the endpoint renders a token it signed, and calls one it did not stale', async () => {
		const html = await (await fetch(url('/html'))).text();
		const token = TOKEN.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';
		const response = await askFor([token, `${token}x`]);

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		const lines = (await response.text())
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		const byIndex = Object.fromEntries(
			lines.map((line) => [line.i[0], line])
		);
		expect(byIndex[0].html).toContain('HELLO Html 0');
		expect(byIndex[1]).toEqual({ i: [1], stale: true });
	});

	['/forecast', '/forecast-captured', '/forecast-html'].forEach((path) => {
		test(`${path}: a deferred Vue island hydrates with its server data`, async () => {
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
					() =>
						document.querySelector(
							'[data-component="Forecast"][data-island="true"][data-hydrated="true"]'
						) !== null
				);
				await page
					.getByTestId('forecast-wait')
					.waitFor({ state: 'detached' });
				expect(await page.getByTestId('forecast').textContent()).toBe(
					'SUNNY 0'
				);
				await page.getByTestId('forecast').click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="forecast"]')
							?.textContent === 'SUNNY 1'
				);
				expect(
					await page.evaluate(() =>
						Reflect.get(window, '__forecastFetched')
					)
				).toBeUndefined();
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
		}, 60_000);
	});

	(MODE === 'start'
		? ['/card-captured', '/card-html', '/card-svelte', '/card-vue']
		: ['/card-html', '/card-svelte', '/card-vue']
	).forEach((path) => {
		test(`${path}: without JavaScript the slot content is in the page`, async () => {
			const html = await (await fetch(url(path))).text();

			expect(html).toMatch(TOKEN);
			expect(html).toContain('SLOT FROM PAGE');
			expect(html).toContain('data-absolute-slot-key=');
		});
	});

	[
		'/card',
		'/card-captured',
		'/card-html',
		'/card-svelte',
		'/card-vue'
	].forEach((path) => {
		test(`${path}: the slot content moves into the deferred island`, async () => {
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
					() =>
						document.querySelector(
							'[data-component="Card"][data-island="true"][data-hydrated="true"]'
						) !== null
				);
				await page
					.getByTestId('card-wait')
					.waitFor({ state: 'detached' });
				const placed = () =>
					page.evaluate(() => {
						const bodies = document.querySelectorAll(
							'[data-testid="card-body"]'
						);
						const [body] = Array.from(bodies);

						return {
							count: bodies.length,
							inSlot:
								body?.closest(
									'[data-component="Card"][data-island="true"] absolute-slot[name="body"]'
								) !== null,
							text: body?.textContent
						};
					});
				expect(await placed()).toEqual({
					count: 1,
					inSlot: true,
					text: 'SLOT FROM PAGE'
				});
				await page.getByTestId('card').click();
				await page.waitForFunction(
					() =>
						document.querySelector('[data-testid="card"]')
							?.textContent === 'CARD 1'
				);
				expect(await placed()).toEqual({
					count: 1,
					inSlot: true,
					text: 'SLOT FROM PAGE'
				});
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
		}, 60_000);
	});

	test('the endpoint sends a Vue island its server data', async () => {
		const html = await (await fetch(url('/forecast-html'))).text();
		const token = TOKEN.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';
		const [line] = (await (await askFor([token])).text())
			.split('\n')
			.filter(Boolean)
			.map((entry) => JSON.parse(entry));

		expect(line.html).toContain('SUNNY 0');
		expect(line.data).toEqual({ forecast: { data: { sky: 'SUNNY' } } });
	});

	test('the endpoint refuses another site', async () => {
		const response = await askFor(['x.y'], {
			'sec-fetch-site': 'cross-site'
		});

		expect(response.status).toBe(403);
	});

	if (MODE === 'start')
		test('the signing key is not served', async () => {
			const response = await fetch(url('/island-signing-key'));
			await response.body?.cancel();

			expect(response.status).toBe(404);
		});
});
