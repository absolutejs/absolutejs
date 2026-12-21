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

/* `<Route load>` on the Svelte router, in a real app.
 *
 * A route's `load` runs on the server before the page renders, so the
 * HTML has its data; the browser hydrates with it and does not run it
 * again; a later navigation runs it in the browser before the swap. What
 * a load decides is the response: a redirect, and the status of an error
 * its route's `error` snippet shows. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	svelteDirectory: './svelte'
});
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';

const { absolutejs, manifest } = await prepare();

const blog = ({ request }: { request: Request }) =>
	handleSveltePageRequest({
		indexPath: asset(manifest, 'BlogIndex'),
		pagePath: asset(manifest, 'Blog'),
		props: { url: request.url },
		request
	});

export const server = new Elysia()
	.use(absolutejs)
	.get('/blog', blog)
	.get('/blog/*', blog)
	.use(networking);
`,
	'svelte/pages/Blog.svelte': `<script lang="ts">
	import { redirect } from '@absolutejs/absolute/svelte/router';
	import Link from '@absolutejs/absolute/svelte/router/Link.svelte';
	import Route from '@absolutejs/absolute/svelte/router/Route.svelte';
	import Router from '@absolutejs/absolute/svelte/router/Router.svelte';

	let { url }: { url?: string } = $props();
	let clicks = $state(0);

	const ranOn = () => {
		if (typeof window === 'undefined') return 'server';
		const runs = Number(Reflect.get(window, '__loaderRuns') ?? 0);
		Reflect.set(window, '__loaderRuns', runs + 1);

		return 'browser';
	};

	const loadList = () => ({
		ids: Array.from({ length: 40 }, (_, index) => index + 1)
	});

	const loadPost = async ({ params }: { params: { id: string } }) => {
		await new Promise((done) => setTimeout(done, 30));

		return { ranOn: ranOn(), title: \`Post \${params.id}\` };
	};
</script>

<Router {url}>
	<button id="layout-count" onclick={() => (clicks += 1)} type="button">
		layout {clicks}
	</button>
	<Route path="/blog" load={loadList}>
		{#snippet content(_params, list)}
			<ul id="list">
				{#each list.ids as id (id)}
					<li style="height: 120px">
						<Link to={\`/blog/\${id}\`} id={\`to-post-\${id}\`} prefetch="none">Post {id}</Link>
					</li>
				{/each}
			</ul>
		{/snippet}
	</Route>
	<Route path="/blog/private" load={() => redirect('/blog')}>
		{#snippet content()}<p>never</p>{/snippet}
	</Route>
	<Route
		path="/blog/broken"
		load={() => {
			throw new Error('loader broke');
		}}
	>
		{#snippet content()}<p>never</p>{/snippet}
		{#snippet error(reason)}<p id="failure">{reason instanceof Error ? reason.message : 'failed'}</p>{/snippet}
	</Route>
	<Route
		path="/blog/gone"
		load={() => {
			throw Object.assign(new Error('gone'), { status: 404 });
		}}
	>
		{#snippet content()}<p>never</p>{/snippet}
		{#snippet error()}<p id="gone">gone</p>{/snippet}
	</Route>
	<Route path="/blog/:id" load={loadPost}>
		{#snippet content(_params, post)}
			<article>
				<h1 id="title">{post.title}</h1>
				<p id="ran-on">{post.ranOn}</p>
			</article>
		{/snippet}
	</Route>
</Router>
`
};

/* `svelte: { async: true }`: every component compiles in Svelte's async
 * mode, so `await` works in markup. */
const ASYNC_FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	svelte: { async: true },
	svelteDirectory: './svelte'
});
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/blog', ({ request }) =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'AnswerIndex'),
			pagePath: asset(manifest, 'Answer'),
			request
		})
	)
	.use(networking);
`,
	'svelte/pages/Answer.svelte': `<script lang="ts">
	let clicks = $state(0);
	const answer = (value: number) => Promise.resolve(value);
</script>

<p id="answer">{await answer(42)}</p>
<button id="clicks" onclick={() => (clicks += 1)} type="button">clicks {clicks}</button>
`
};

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

const createApp = async (name: string, files: Record<string, string>) => {
	const root = await mkdtemp(
		join(tmpdir(), `absolute-svelte-route-load-${name}-`)
	);
	await Promise.all(
		Object.entries(files).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);

	return root;
};

/* Processes whose command line names the app folder: the server child that
 * `absolute dev` / `absolute start` spawned. */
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

const startApp = async (mode: 'dev' | 'start', files = FILES) => {
	const root = await createApp(mode, files);
	const port = await getAvailablePort();
	const args =
		mode === 'dev'
			? ['bun', CLI_ENTRY, 'dev', 'server.ts']
			: [
					'bun',
					CLI_ENTRY,
					'start',
					'server.ts',
					'--outdir',
					'start-build'
				];
	const proc = Bun.spawn(args, {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: mode === 'dev' ? 'development' : 'production',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'ignore'
	});
	const baseUrl = `http://localhost:${port}`;
	const stop = async () => {
		proc.kill();
		await proc.exited;
		await killSurvivors(root);
		await rm(root, { force: true, recursive: true });
	};

	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			const response = await fetch(`${baseUrl}/blog`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${mode} did not serve /blog`);
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

const textOf = (page: Page, selector: string) =>
	page.evaluate(
		(target) => document.querySelector(target)?.textContent?.trim() ?? '',
		selector
	);

const checkResponses = async (baseUrl: string) => {
	const post = await fetch(`${baseUrl}/blog/7`);
	expect(post.status).toBe(200);
	const html = await post.text();
	expect(html).toContain('<h1 id="title">Post 7</h1>');
	expect(html).toContain('<p id="ran-on">server</p>');
	expect(html).toContain('__ABS_SVELTE_ROUTE_DATA__');

	const redirected = await fetch(`${baseUrl}/blog/private`, {
		redirect: 'manual'
	});
	expect(redirected.status).toBe(302);
	expect(redirected.headers.get('location')).toBe('/blog');

	const broken = await fetch(`${baseUrl}/blog/broken`);
	expect(broken.status).toBe(500);
	expect(await broken.text()).toContain('<p id="failure">loader broke</p>');

	const gone = await fetch(`${baseUrl}/blog/gone`);
	expect(gone.status).toBe(404);
	expect(await gone.text()).toContain('<p id="gone">gone</p>');
};

const checkInBrowser = async (baseUrl: string) => {
	const errors: string[] = [];
	const messages: string[] = [];
	const session = await openPage(`${baseUrl}/blog/7`, {
		consoleLog: (message) => messages.push(message),
		onPage: (page) => {
			page.on('pageerror', (error) => errors.push(error.message));
		}
	});
	try {
		const { page } = session;
		// Hydrated: the layout responds.
		await page.waitForFunction(
			() => {
				const button = document.getElementById('layout-count');
				button?.click();

				return button?.textContent?.trim() !== 'layout 0';
			},
			undefined,
			{ polling: 100, timeout: 20_000 }
		);
		expect(await textOf(page, '#ran-on')).toBe('server');
		// Hydrating ran no loader in the browser.
		expect(
			await page.evaluate(() => Reflect.get(window, '__loaderRuns') ?? 0)
		).toBe(0);
		await page.evaluate(() => Reflect.set(window, '__sameDocument', true));

		// Back to the list, scroll down, open a post near the bottom.
		await page.goto(`${baseUrl}/blog`);
		await page.waitForSelector('#to-post-38');
		await page.waitForFunction(
			() => {
				const button = document.getElementById('layout-count');
				button?.click();

				return button?.textContent?.trim() !== 'layout 0';
			},
			undefined,
			{ polling: 100, timeout: 20_000 }
		);
		await page.evaluate(() => Reflect.set(window, '__sameDocument', true));
		await page.evaluate(() => window.scrollTo(0, 3000));
		await page.waitForFunction(() => window.scrollY >= 2900);
		await page.click('#to-post-38');
		await page.waitForFunction(
			() => document.getElementById('title')?.textContent === 'Post 38',
			undefined,
			{ timeout: 10_000 }
		);
		// The loader ran in the browser, without a document load, and the
		// new page starts at the top.
		expect(await textOf(page, '#ran-on')).toBe('browser');
		expect(
			await page.evaluate(() => Reflect.get(window, '__sameDocument'))
		).toBe(true);
		expect(await page.evaluate(() => window.scrollY)).toBe(0);

		// Back restores where the list was scrolled to.
		await page.goBack();
		await page.waitForSelector('#to-post-38');
		await page.waitForFunction(() => window.scrollY >= 2900, undefined, {
			timeout: 5_000
		});

		expect(errors).toEqual([]);
		expect(
			messages.filter((message) =>
				/hydrat|did(n't| not) match|mismatch/i.test(message)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

describe('Svelte router <Route load>', () => {
	let app: RunningApp | undefined;
	beforeAll(async () => {
		await ensureDistBuild();
	}, 600_000);
	afterAll(async () => {
		await app?.stop();
	});

	test('absolute start', async () => {
		app = await startApp('start');
		await checkResponses(app.baseUrl);
		await checkInBrowser(app.baseUrl);
		await app.stop();
		app = undefined;
	}, 600_000);

	test('svelte.async: await in markup renders on the server and hydrates', async () => {
		app = await startApp('start', ASYNC_FILES);
		const html = await (await fetch(`${app.baseUrl}/blog`)).text();
		expect(html).toContain('<p id="answer">42</p>');
		const errors: string[] = [];
		const session = await openPage(`${app.baseUrl}/blog`, {
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
			}
		});
		try {
			await session.page.waitForFunction(
				() => {
					const button = document.getElementById('clicks');
					button?.click();

					return button?.textContent?.trim() !== 'clicks 0';
				},
				undefined,
				{ polling: 100, timeout: 20_000 }
			);
			expect(await textOf(session.page, '#answer')).toBe('42');
			expect(errors).toEqual([]);
		} finally {
			await session.close();
		}
		await app.stop();
		app = undefined;
	}, 600_000);

	test('absolute dev', async () => {
		app = await startApp('dev');
		await checkResponses(app.baseUrl);
		await checkInBrowser(app.baseUrl);
		await app.stop();
		app = undefined;
	}, 600_000);
});
