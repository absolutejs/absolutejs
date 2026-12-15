import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* File routes whose pages are React Server Components
 * (docs/FILE_ROUTER_PLAN.md, docs/REACT_SERVER_COMPONENTS_PLAN.md):
 * `<reactServerComponentsDirectory>/routes/**` under `absolute start` and
 * `absolute dev`. An async page inside a root layout that owns the
 * document, a `[slug]` route with a co-located `load`/`beforeHandle`
 * inside a nested async layout, catch-all and group segments, Next's
 * Promise-shaped `params`/`searchParams`, the folder `error` and
 * `not-found` conventions, and a "use client" counter that hydrates.
 *
 * react-server-dom-webpack is a peer the application installs. When the
 * repo's node_modules has no copy, point ABSOLUTE_TEST_REACT_SERVER_DOM at
 * an unpacked react-server-dom-webpack package matching react's version. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const FIXTURE = join(repoRoot, 'tests', 'fixtures', 'react-server-file-routes');
const PROD_PORT = 4560;
const DEV_PORT = 4561;

const resolveFlightPackage = () => {
	const configured = process.env.ABSOLUTE_TEST_REACT_SERVER_DOM;
	if (configured) return existsSync(configured) ? configured : undefined;
	try {
		return dirname(
			Bun.resolveSync('react-server-dom-webpack/package.json', repoRoot)
		);
	} catch {
		return undefined;
	}
};
const flightPackage = resolveFlightPackage();

const CONFIG_TS = `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	fileRoutes: true,
	reactServerComponentsDirectory: './rsc'
});
`;

const SERVER_TS = `import { Elysia } from 'elysia';
import { fileRoutes, networking, prepare } from '@absolutejs/absolute';
import { routeTree } from './src/routes.gen';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.use(fileRoutes(routeTree, manifest))
	.get('/manifest', () => manifest)
	.use(networking);
`;

/* As in react-server-components.test.ts: link the repo's packages, the
 * checkout as @absolutejs/absolute, and copy the Flight runtime so it
 * resolves react-dom from the project. */
const prepareProject = async (projectRoot: string, flightDir: string) => {
	await cp(FIXTURE, projectRoot, {
		recursive: true,
		filter: (source) =>
			!/[\\/](?:node_modules|build|\.absolutejs)([\\/]|$)/.test(source)
	});
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter(
				(name) =>
					name !== '@absolutejs' &&
					name !== '.bin' &&
					name !== 'react-server-dom-webpack'
			)
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(repoRoot, join(target, '@absolutejs', 'absolute')),
		cp(flightDir, join(target, 'react-server-dom-webpack'), {
			recursive: true
		})
	]);
	await writeFile(join(projectRoot, 'absolute.config.ts'), CONFIG_TS);
	await writeFile(join(projectRoot, 'server.ts'), SERVER_TS);
};

const waitForServer = async (port: number) => {
	for (let attempt = 0; attempt < 240; attempt++) {
		try {
			const response = await fetch(`http://localhost:${port}/manifest`);
			if (response.ok) return;
		} catch {
			// not listening yet
		}
		await Bun.sleep(250);
	}
	throw new Error(`server on ${port} did not start`);
};

type RunningServer = { log: () => Promise<string>; stop: () => Promise<void> };

const startServer = (
	projectRoot: string,
	command: 'dev' | 'start',
	port: number
) => {
	const proc = Bun.spawn(['bun', CLI_ENTRY, command, 'server.ts'], {
		cwd: projectRoot,
		env: {
			...process.env,
			ABSOLUTE_PORT: String(port),
			FORCE_COLOR: '0',
			NODE_ENV: command === 'start' ? 'production' : 'development',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'pipe',
		stdin: 'pipe',
		stdout: 'pipe'
	});
	const output = Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);
	const running: RunningServer = {
		log: async () => Bun.stripANSI((await output).join('\n')),
		stop: async () => {
			proc.kill();
			await proc.exited;
		}
	};

	return running;
};

type Fetched = { body: string; location: string | null; status: number };

const PAGE_HEADERS: Record<string, string> = { accept: 'text/html' };

const fetchPage = async (port: number, path: string) => {
	const response = await fetch(`http://localhost:${port}${path}`, {
		headers: PAGE_HEADERS,
		redirect: 'manual'
	});
	const fetched: Fetched = {
		body: await response.text(),
		location: response.headers.get('location'),
		status: response.status
	};

	return fetched;
};

const PATHS = [
	'/',
	'/?tab=a&tab=b',
	'/blog/hello',
	'/blog/missing',
	'/blog/secret',
	'/docs/guide/routing',
	'/pricing',
	'/boom',
	'/nowhere/at/all'
] as const;

type Snapshot = Partial<Record<(typeof PATHS)[number], Fetched>>;

const fetchAll = async (port: number) => {
	const entries = await Promise.all(
		PATHS.map(async (path) => [path, await fetchPage(port, path)] as const)
	);
	const snapshot: Snapshot = Object.fromEntries(entries);

	return snapshot;
};

type HydrationCheck = {
	after: string | null;
	before: string | null;
	errors: string[];
};

/* Hydration is done when a click updates the client component. */
const clickCounter = async (port: number, path: string, expected: string) => {
	const errors: string[] = [];
	const session = await openPage(`http://localhost:${port}${path}`, {
		consoleLog: (message) => {
			if (/error|refused|violat|mismatch/i.test(message))
				errors.push(message);
		}
	});
	try {
		session.page.on('pageerror', (error) => errors.push(error.message));
		const counter = session.page.getByTestId('counter');
		const before = await counter.textContent();
		await counter.click();
		await session.page.waitForFunction(
			(text) =>
				document.querySelector('[data-testid="counter"]')
					?.textContent === text,
			expected,
			{ timeout: 10_000 }
		);
		const check: HydrationCheck = {
			after: await counter.textContent(),
			before,
			errors
		};

		return check;
	} finally {
		await session.close();
	}
};

/* Under `absolute dev`: an edited route page renders on the next request,
 * and a route file added while the server runs answers. */
type DevEdits = { added: Fetched | undefined; edited: string };

const refetchUntil = async (
	port: number,
	path: string,
	done: (page: Fetched) => boolean
) => {
	for (let attempt = 0; attempt < 80; attempt++) {
		const page = await fetchPage(port, path);
		if (done(page)) return page;
		await Bun.sleep(250);
	}

	return undefined;
};

const editWhileRunning = async (projectRoot: string, port: number) => {
	const postPath = join(projectRoot, 'rsc', 'routes', 'blog', '[slug].tsx');
	const source = await readFile(postPath, 'utf8');
	await writeFile(
		postPath,
		source.replace('slug={slug}', 'edited slug={slug}')
	);
	const edited = await refetchUntil(port, '/blog/world', (page) =>
		page.body.includes('edited slug=')
	);
	await writeFile(
		join(projectRoot, 'rsc', 'routes', 'added.tsx'),
		`const Added = async () => <p data-testid="added">added while running</p>;\n\nexport default Added;\n`
	);
	const added = await refetchUntil(
		port,
		'/added',
		(page) =>
			page.status === 200 && page.body.includes('added while running')
	);
	const edits: DevEdits = { added, edited: edited?.body ?? '' };

	return edits;
};

type ModeResult = {
	blogHydration: HydrationCheck;
	devEdits?: DevEdits;
	homeHydration: HydrationCheck;
	log: string;
	pages: Snapshot;
};

const runMode = async (
	projectRoot: string,
	command: 'dev' | 'start',
	port: number
) => {
	const server = startServer(projectRoot, command, port);
	try {
		await waitForServer(port);
		const pages = await fetchAll(port);
		const homeHydration = await clickCounter(port, '/', 'Count: 6');
		const blogHydration = await clickCounter(
			port,
			'/blog/hello',
			'Views: 11'
		);
		const devEdits =
			command === 'dev'
				? await editWhileRunning(projectRoot, port)
				: undefined;
		await server.stop();
		const result: ModeResult = {
			blogHydration,
			devEdits,
			homeHydration,
			log: await server.log(),
			pages
		};

		return result;
	} catch (error) {
		await server.stop();
		console.error(await server.log());
		throw error;
	}
};

let root = '';
let prod: ModeResult | undefined;
let dev: ModeResult | undefined;
let routeModule = '';

// Read once the servers have run: the tests are declared before that.
const MODES = [
	['production', () => prod],
	['dev', () => dev]
] as const;

describe.skipIf(!flightPackage)('React Server Components file routes', () => {
	beforeAll(async () => {
		if (!flightPackage) return;
		await ensureDistBuild();
		root = await mkdtemp(join(tmpdir(), 'absolute-rsc-routes-'));
		await prepareProject(root, flightPackage);
		prod = await runMode(root, 'start', PROD_PORT);
		routeModule = await readFile(
			join(root, 'src', 'routes.gen.ts'),
			'utf8'
		);
		dev = await runMode(root, 'dev', DEV_PORT);
	}, 600_000);

	afterAll(async () => {
		if (root) await rm(root, { force: true, recursive: true });
	});

	test('the route module serves the RSC routes through reactServerFileRoute', () => {
		expect(routeModule).toContain(
			"import { reactServerFileRoute } from '@absolutejs/absolute/react/server';"
		);
		expect(routeModule).toContain("path: '/blog/:slug'");
		expect(routeModule).toContain("path: '/docs/*'");
		expect(routeModule).toContain("path: '/pricing'");
		// The page and its layouts live in the react-server bundle only.
		expect(routeModule).not.toContain('page: () => import(');
		expect(routeModule).not.toContain('layouts: [');
	});

	test('dev: an edited route page renders on the next request', () => {
		expect(dev?.devEdits?.edited).toContain('edited slug=<!-- -->world');
		expect(dev?.devEdits?.edited).toContain('data-testid="blog-layout"');
	});

	test('dev: a route file added while the server runs answers', () => {
		expect(dev?.devEdits?.added?.status).toBe(200);
		expect(dev?.devEdits?.added?.body).toContain(
			'data-testid="root-layout"'
		);
	});

	for (const [label, result] of MODES)
		describe(label, () => {
			test('an async page renders inside the root layout, which owns the document', () => {
				const home = result()?.pages['/'];
				expect(home?.status).toBe(200);
				expect(home?.body).toContain('<html lang="en">');
				expect(home?.body).toContain('data-testid="root-layout"');
				expect(home?.body).toContain('Home rendered by Bun');
				expect(home?.body).toContain(
					'<li>alpha</li><li>beta</li><li>gamma</li>'
				);
				expect(home?.body).toContain('tab=<!-- -->none');
				expect(home?.body).toContain('Count<!-- -->: <!-- -->5');
				expect(home?.body.match(/<title>/g)?.length).toBe(1);
			});

			test('searchParams arrive Promise-shaped, a repeated key as an array', () => {
				expect(result()?.pages['/?tab=a&tab=b']?.body).toContain(
					'tab=<!-- -->a,b'
				);
			});

			test('a [param] route gets its load props, awaited params and nested layout', () => {
				const post = result()?.pages['/blog/hello'];
				expect(post?.status).toBe(200);
				expect(post?.body).toContain('data-testid="root-layout"');
				expect(post?.body).toContain('data-testid="blog-layout"');
				expect(post?.body).toContain('layout sees <!-- -->hello');
				expect(post?.body).toContain('Hello, server components');
				expect(post?.body).toContain('slug=<!-- -->hello');
				expect(post?.body).toContain('Views<!-- -->: <!-- -->10');
				// The layout wraps the page: root, then blog, then the post.
				const order = [
					'data-testid="root-layout"',
					'data-testid="blog-layout"',
					'data-testid="post-title"'
				].map((marker) => post?.body.indexOf(marker) ?? -1);
				expect(order).toEqual([...order].sort((a, b) => a - b));
				expect(order[0]).toBeGreaterThan(-1);
			});

			test('beforeHandle answers before the page renders', () => {
				const secret = result()?.pages['/blog/secret'];
				expect(secret?.status).toBe(302);
				expect(secret?.location).toBe('/');
			});

			test('load throwing NotFound renders the folder not-found inside its layouts', () => {
				const missing = result()?.pages['/blog/missing'];
				expect(missing?.status).toBe(404);
				expect(missing?.body).toContain('No such post');
				expect(missing?.body).toContain('data-testid="blog-layout"');
				expect(missing?.body).toContain('data-testid="root-layout"');
			});

			test('an address no route answers gets the root not-found', () => {
				const nowhere = result()?.pages['/nowhere/at/all'];
				expect(nowhere?.status).toBe(404);
				expect(nowhere?.body).toContain('Nothing here');
				expect(nowhere?.body).toContain('data-testid="root-layout"');
			});

			test('a page that throws renders the folder error convention', () => {
				const boom = result()?.pages['/boom'];
				expect(boom?.status).toBe(500);
				expect(boom?.body).toContain('Something went wrong');
				expect(boom?.body).toContain('data-testid="root-layout"');
			});

			test('catch-all and group segments, params read synchronously', () => {
				const docs = result()?.pages['/docs/guide/routing'];
				expect(docs?.status).toBe(200);
				expect(docs?.body).toContain('docs at <!-- -->guide/routing');
				const pricing = result()?.pages['/pricing'];
				expect(pricing?.status).toBe(200);
				expect(pricing?.body).toContain('Pricing from a group');
			});

			test('the "use client" counters hydrate', () => {
				const current = result();
				expect(current?.homeHydration.before).toBe('Count: 5');
				expect(current?.homeHydration.after).toBe('Count: 6');
				expect(current?.homeHydration.errors).toEqual([]);
				expect(current?.blogHydration.before).toBe('Views: 10');
				expect(current?.blogHydration.after).toBe('Views: 11');
				expect(current?.blogHydration.errors).toEqual([]);
			});

			test('server code stays out of the page', () => {
				for (const page of Object.values(result()?.pages ?? {}))
					expect(page.body).not.toContain('Bun.sleep');
			});
		});
});
