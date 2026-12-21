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

/* `<UniversalRouter routes>`: react-router's data mode in a real app.
 *
 * Route loaders run on the server before the page is sent, so the HTML
 * has their data; the browser hydrates with it and does not run them
 * again; a later navigation runs them in the browser. What a loader
 * decides is the response: a redirect, the app's 404 for an address no
 * route matches, and the status of an error its route's `errorElement`
 * shows. Back restores the scroll position. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	reactDirectory: './react'
});
`,
	'react/pages/Blog.tsx': `import { Link, UniversalRouter } from '@absolutejs/absolute/react/router';
import { useState } from 'react';
import { data, Outlet, redirect, type RouteObject, useLoaderData, useRouteError } from 'react-router';

const ranOn = () => {
	if (typeof window === 'undefined') return 'server';
	const runs = Number(Reflect.get(window, '__loaderRuns') ?? 0);
	Reflect.set(window, '__loaderRuns', runs + 1);

	return 'browser';
};

const Layout = () => {
	const [clicks, setClicks] = useState(0);

	return (
		<div>
			<button id="layout-count" onClick={() => setClicks(clicks + 1)} type="button">
				layout {clicks}
			</button>
			<Outlet />
		</div>
	);
};

const List = () => {
	const { ids } = useLoaderData<{ ids: number[] }>();

	return (
		<ul id="list">
			{ids.map((id) => (
				<li key={id} style={{ height: '120px' }}>
					<Link href={\`/blog/\${id}\`} id={\`to-post-\${id}\`}>Post {id}</Link>
				</li>
			))}
		</ul>
	);
};

const Post = () => {
	const post = useLoaderData<{ ranOn: string; title: string }>();

	return (
		<article>
			<h1 id="title">{post.title}</h1>
			<p id="ran-on">{post.ranOn}</p>
		</article>
	);
};

const Failure = () => {
	const error = useRouteError();

	return <p id="failure">{error instanceof Error ? error.message : 'failed'}</p>;
};

const routes: RouteObject[] = [
	{
		children: [
			{
				element: <List />,
				index: true,
				loader: () => ({ ids: Array.from({ length: 40 }, (_, index) => index + 1) })
			},
			{ loader: () => redirect('/blog'), path: 'private' },
			{
				element: <p>never</p>,
				errorElement: <Failure />,
				loader: () => {
					throw new Error('loader broke');
				},
				path: 'broken'
			},
			{
				element: <p>never</p>,
				errorElement: <p id="gone">gone</p>,
				loader: () => {
					throw data(null, { status: 404 });
				},
				path: 'gone'
			},
			{
				element: <Post />,
				loader: async ({ params }) => {
					await new Promise((done) => setTimeout(done, 30));

					return { ranOn: ranOn(), title: \`Post \${params.id}\` };
				},
				path: ':id'
			}
		],
		element: <Layout />,
		path: '/blog'
	}
];

export const Blog = ({ url }: { url?: string }) => (
	<html lang="en">
		<head>
			<title>Data router</title>
		</head>
		<body>
			<UniversalRouter routes={routes} url={url} />
		</body>
	</html>
);
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { Blog } from './react/pages/Blog';

const { absolutejs, manifest } = await prepare();

const blog = ({ request }: { request: Request }) =>
	handleReactPageRequest({
		index: asset(manifest, 'BlogIndex'),
		Page: Blog,
		props: { url: request.url },
		request
	});

export const server = new Elysia()
	.use(absolutejs)
	.get('/blog', blog)
	.get('/blog/*', blog)
	.use(networking);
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

const createApp = async (name: string) => {
	const root = await mkdtemp(
		join(tmpdir(), `absolute-react-data-router-${name}-`)
	);
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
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

const startApp = async (mode: 'dev' | 'start') => {
	const root = await createApp(mode);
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
	expect(html).toContain('__staticRouterHydrationData');

	const redirected = await fetch(`${baseUrl}/blog/private`, {
		redirect: 'manual'
	});
	expect(redirected.status).toBe(302);
	expect(redirected.headers.get('location')).toBe('/blog');

	const unmatched = await fetch(`${baseUrl}/blog/7/comments`);
	expect(unmatched.status).toBe(404);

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
				/hydrat|did(n't| not) match|HydrateFallback/i.test(message)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

describe('UniversalRouter in data mode', () => {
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

	test('absolute dev', async () => {
		app = await startApp('dev');
		await checkResponses(app.baseUrl);
		await checkInBrowser(app.baseUrl);
		await app.stop();
		app = undefined;
	}, 600_000);
});
