import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import {
	linkNodeModules,
	writeFileRoutesFixture
} from '../../helpers/fileRoutesFixture';

/* File routes (docs/FILE_ROUTER_PLAN.md, Phase 1): React and Svelte route
 * files with typed `load` modules, served by `absolute start` and
 * `absolute dev` from the route module the build generates, and a route
 * file added while `absolute dev` runs answers without a restart. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PROD_PORT = 4522;
const DEV_PORT = 4523;
const READY_ATTEMPTS = 240;
const READY_INTERVAL_MS = 250;

type Page = { body: string; location: string | null; status: number };

const get = async (port: number, path: string) => {
	const response = await fetch(`http://localhost:${port}${path}`, {
		redirect: 'manual'
	});
	const page: Page = {
		body: await response.text(),
		location: response.headers.get('location'),
		status: response.status
	};

	return page;
};

const waitFor = async (check: () => Promise<boolean>, label: string) => {
	for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(READY_INTERVAL_MS);
	}
	throw new Error(`timed out waiting for ${label}`);
};

const spawnCli = (root: string, args: string[], env: Record<string, string>) =>
	Bun.spawn(['bun', CLI_ENTRY, ...args], {
		cwd: root,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1', ...env },
		stderr: 'pipe',
		stdout: 'pipe'
	});

const createApp = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-file-routes-'));
	await writeFileRoutesFixture(root);
	await linkNodeModules(root);

	return root;
};

const expectRoutes = async (port: number) => {
	const home = await get(port, '/');
	const post = await get(port, '/blog/hello-world?view=compact');
	const secret = await get(port, '/blog/secret');
	const docs = await get(port, '/docs');
	const topic = await get(port, '/docs/routing');

	expect(home.status).toBe(200);
	expect(home.body).toContain('FILE_HOME');
	expect(post.status).toBe(200);
	expect(post.body).toContain('<h1 id="title">POST_HELLO-WORLD</h1>');
	expect(post.body).toContain('<p id="view">compact</p>');
	// The page's props reach the client for hydration, with its index.
	expect(post.body).toContain('"title":"POST_HELLO-WORLD"');
	expect(post.body).toMatch(/RouteBlogSlug[0-9a-z]{6}/);
	expect(secret.status).toBe(302);
	expect(secret.location).toBe('/');
	expect((await get(port, '/blog')).body).toContain('FILE_BLOG_INDEX');
	expect(docs.body).toContain('SVELTE_DOCS_INDEX');
	expect(topic.body).toContain('<h1 id="topic">TOPIC_routing</h1>');
	expect(topic.body).toContain('SVELTE_CHILD');
	expect(topic.body).toMatch(/RouteDocsTopic[0-9a-z]{6}/);
	/* A (group) folder names no path segment. */
	const pricing = await get(port, '/plans/pricing');
	expect(pricing.body).toContain('FILE_PRICING');
	expect((await get(port, '/marketing/plans/pricing')).status).toBe(404);

	/* Nested layouts, in order: the group's layout owns the document and
	 * the `plans/` layout sits inside it, so the markup nests
	 * marketing-layout → plans-layout → page. Asserting that both ids
	 * merely APPEAR would pass with the nesting inverted, which is the
	 * mistake a `reduce` instead of a `reduceRight` would make — hence a
	 * single ordered match. */
	expect(
		/<div id="marketing-layout">[\s\S]*?<section id="plans-layout">[\s\S]*?FILE_PRICING/.test(
			pricing.body
		)
	).toBe(true);
	/* A layout wraps only the routes below it. `/blog` is outside the
	 * group, and nothing above it declares a layout, so it keeps
	 * rendering its own document. */
	const blog = await get(port, '/blog');
	expect(blog.body).toContain('FILE_BLOG_INDEX');
	expect(blog.body).not.toContain('marketing-layout');
	expect(blog.body).not.toContain('plans-layout');

	/* An [[optional]] segment serves both paths, and `load` runs on each —
	 * the shorter path carries no params at all, which is where a
	 * required-params check would have skipped it and rendered the page
	 * with nothing. */
	const guide = await get(port, '/guide');
	const frGuide = await get(port, '/fr/guide');
	expect(guide.status).toBe(200);
	expect(guide.body).toContain('<p id="lang">none</p>');
	expect(frGuide.status).toBe(200);
	expect(frGuide.body).toContain('<p id="lang">fr</p>');
	expect(frGuide.body).toContain('<p id="guide">FILE_GUIDE</p>');
	// One page serving both: the same manifest entry, so the same index.
	const indexOf = (body: string) =>
		/RouteLangGuide[0-9a-z]{6}/.exec(body)?.[0];
	expect(indexOf(guide.body)).toBeDefined();
	expect(indexOf(frGuide.body)).toBe(indexOf(guide.body));

	/* A [...catchAll] matches the rest of the path and reads it under the
	 * name the file gave it, not Elysia's `*`. */
	const deep = await get(port, '/docs/a/b/c');
	expect(deep.status).toBe(200);
	expect(deep.body).toContain('CATCH_a/b/c');
	// The static sibling still wins over it.
	expect(topic.body).toContain('<h1 id="topic">TOPIC_routing</h1>');

	/* A Vue route: its `load` props render, and the private sibling it
	 * imports compiles with it — which is the part that would break if a
	 * Vue route were flattened out of the mirrored generated tree. */
	const item = await get(port, '/shop/widget');
	expect(item.status).toBe(200);
	expect(item.body).toContain('ITEM_widget');
	expect(item.body).toContain('VUE_CHILD');
	expect(item.body).toMatch(/RouteShopItem[0-9a-z]{6}/);
	/* Two layouts over it, nested outer → inner. Ordered, since both ids
	 * appearing would hold with the nesting inverted. */
	expect(
		/<div id="vue-root-layout">[\s\S]*?<section id="shop-layout">[\s\S]*?ITEM_widget/.test(
			item.body
		)
	).toBe(true);
	/* The private sibling has no route of its own: `/shop/_Tag` is served
	 * by the `[item]` route with `_Tag` as the param, which is also why
	 * this cannot be asserted as a 404 the way `/_parts/Shell` is — there
	 * is a param route at that depth to catch it. */
	expect((await get(port, '/shop/_Tag')).body).toContain('ITEM__Tag');

	/* HTML and HTMX routes: the file the build produced, served as-is. The
	 * `<abs-include>` is the assertion that matters — it resolves against
	 * the page's source location, so it only expands if the route's output
	 * tree kept its source folder. */
	const handbook = await get(port, '/handbook');
	expect(handbook.status).toBe(200);
	expect(handbook.body).toContain('HTML_ROUTE_HANDBOOK');
	expect(handbook.body).toContain('HTML_BANNER');
	expect(handbook.body).not.toContain('abs-include');
	// A page in `pages/` is untouched by any of this.
	expect((await get(port, '/panel')).body).toContain('HTMX_ROUTE_PANEL');

	/* An Angular route. `load` returns the page's request context rather
	 * than props, so `NO_CONTEXT` in the body would mean the route served
	 * but the context never reached the component — the failure this
	 * assertion exists for. */
	const report = await get(port, '/reports/q3');
	expect(report.status).toBe(200);
	expect(report.body).toContain('PERIOD_q3');
	expect(report.body).not.toContain('NO_CONTEXT');

	/* The same Angular route under two layouts. Angular wraps them in the
	 * page's source like Svelte and Vue, but writes each layout's own
	 * SELECTOR into the template rather than a local import name, so the
	 * ordered match is also the proof that each layout's `@Component` was
	 * read. Both ids appearing would hold with the nesting inverted. */
	expect(
		/<div id="ng-root-layout">[\s\S]*?<section id="ng-reports-layout">[\s\S]*?PERIOD_q3/.test(
			report.body
		)
	).toBe(true);

	/* A Svelte route under two layouts. Svelte wraps them in the page's
	 * source, so one compiled module carries the whole tree — the ordered
	 * match is the claim, since both ids appearing would hold with the
	 * nesting inverted. */
	const svelteGuide = await get(port, '/guides/routing');
	expect(svelteGuide.status).toBe(200);
	expect(
		/<div id="svelte-root-layout">[\s\S]*?<section id="guides-layout">[\s\S]*?GUIDE_routing/.test(
			svelteGuide.body
		)
	).toBe(true);
	/* A Svelte route in another branch gets the root layout but not the
	 * `guides/` one — a layout wraps only what is below it. */
	expect(topic.body).toContain('svelte-root-layout');
	expect(topic.body).not.toContain('guides-layout');

	/* Folder guards: `vault/layout.server.ts` guards everything under
	 * `/vault`, with no `beforeHandle` in either route's own module. */
	const shut = await get(port, '/vault/door');
	expect(shut.status).toBe(302);
	expect(shut.location).toBe('/');
	expect((await get(port, '/vault/door?key=open')).body).toContain(
		'FILE_VAULT_DOOR'
	);
	// The deeper folder's guard runs too, and only after the outer one.
	expect((await get(port, '/vault/deep/box?level=2')).status).toBe(302);
	const refused = await get(port, '/vault/deep/box?key=open');
	expect(refused.status).toBe(403);
	expect(refused.body).toBe('DEEP_GUARD_REFUSED');
	expect(
		(await get(port, '/vault/deep/box?key=open&level=2')).body
	).toContain('FILE_VAULT_BOX');

	/* `export const ssr = false`: a shell, with the props `load` returned
	 * and none of the page. Each of these pages reads `window`, the React
	 * one as its module loads, so a 200 here is also the server never
	 * having rendered or imported it. */
	for (const [path, marker, label] of [
		['/live/board', 'live-board', 'BOARD_PROP'],
		['/live/feed', 'live-feed', 'FEED_PROP'],
		['/live/panel', 'live-panel', 'PANEL_PROP']
	] as const) {
		const shell = await get(port, path);
		expect(shell.status).toBe(200);
		expect(shell.body).toContain(
			'window.__ABSOLUTE_PAGE_RENDER_MODE__="client"'
		);
		expect(shell.body).toContain(`"label":"${label}"`);
		expect(shell.body).not.toContain(`id="${marker}"`);
	}

	/* `export const client = 'none'`: the page, rendered, with no
	 * JavaScript of its own — no hydration index, no props for one — and
	 * the islands bootstrap for the island it hosts. */
	for (const [path, marker] of [
		['/read/article', 'READ_REACT'],
		['/read/notes', 'READ_SVELTE'],
		['/read/memo', 'READ_VUE'],
		['/read/brief', 'READ_ANGULAR']
	] as const) {
		const served = (await get(port, path)).body;
		// The dev HMR client's own source names the globals checked below.
		const page = served.replace(
			/<script[^>]*data-hmr-client[^>]*>[\s\S]*?<\/script>/,
			''
		);
		const modules = [
			...page.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)
		].map((match) => match[1] ?? '');

		expect(page).toContain(marker);
		expect(page).toContain(
			'<meta name="absolute-page" content="server-only">'
		);
		expect(page).toContain('data-island');
		expect(modules.length).toBeGreaterThan(0);
		expect(modules.every((src) => src.includes('/islands/'))).toBe(true);
		expect(page).not.toMatch(/import\(["'][^"']*indexes/);
		expect(page).not.toContain('__INITIAL_PROPS__');
	}

	// Explicit routes win, registered before or after fileRoutes().
	expect((await get(port, '/about')).body).toBe('EXPLICIT_ABOUT');
	expect((await get(port, '/explicit-first')).body).toBe('EXPLICIT_FIRST');
	// Private (`_`) files are not routes.
	expect((await get(port, '/_parts/Shell')).status).toBe(404);
	expect((await get(port, '/missing')).status).toBe(404);
};

describe('file routes in production', () => {
	let root = '';
	let server: ReturnType<typeof spawnCli> | undefined;

	beforeAll(async () => {
		await ensureDistBuild();
		root = await createApp();
		server = spawnCli(
			root,
			['start', 'server.ts', '--outdir', 'start-build'],
			{ NODE_ENV: 'production', PORT: String(PROD_PORT) }
		);
		await waitFor(
			async () => (await get(PROD_PORT, '/')).status === 200,
			'the production server'
		);
	}, 600_000);

	afterAll(async () => {
		server?.kill();
		await server?.exited;
		if (root) await rm(root, { force: true, recursive: true });
	});

	test('serves React and Svelte file routes with their load props', async () => {
		await expectRoutes(PROD_PORT);
	});

	/* The sitemap is built from a static scan of the project's Elysia
	 * registrations, and a file route is not one — `fileRoutes()`
	 * registers it at run time — so this used to be `<urlset></urlset>`
	 * for a project whose pages are all file routes. Asserted on the
	 * build's own output rather than through the server, because that is
	 * where the file lands. */
	test('lists the file routes in sitemap.xml, entries() expanded', async () => {
		const xml = await readFile(
			join(root, 'start-build', 'sitemap.xml'),
			'utf-8'
		);
		const paths = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map(
			(match) => new URL(match[1] ?? '').pathname
		);

		// Static routes, including one under a (group) and one from HTMX.
		expect(paths).toContain('/plans/pricing');
		expect(paths).toContain('/panel');
		// Dynamic routes come from `entries()` in the server module.
		expect(paths).toContain('/blog/hello');
		expect(paths).toContain('/blog/world');
		// A catch-all entry keeps its slashes.
		expect(paths).toContain('/docs/guide/routing');
		// A dynamic route with no `entries()` is left out, not guessed at.
		expect(paths.some((path) => path.includes(':'))).toBe(false);
		expect(paths).not.toContain('/shop/widget');
	});

	/* `static.routes` holds the folder `/blog/*`: its index is
	 * pre-rendered as it is, and its dynamic route through `entries()`,
	 * which names two slugs. Nothing is rendered for a pattern itself —
	 * which is what the pass did when it took every entry as a literal
	 * path. */
	test('pre-renders a folder: its index, and its dynamic route’s entries()', async () => {
		const prerendered = (name: string) =>
			join(root, 'start-build', '_prerendered', name);

		expect(
			await readFile(prerendered('blog/hello.html'), 'utf-8')
		).toContain('POST_HELLO');
		expect(
			await readFile(prerendered('blog/world.html'), 'utf-8')
		).toContain('POST_WORLD');
		expect(await readFile(prerendered('blog.html'), 'utf-8')).toContain(
			'FILE_BLOG_INDEX'
		);
		expect(existsSync(prerendered('blog/:slug.html'))).toBe(false);
		expect(existsSync(prerendered('blog/*.html'))).toBe(false);
		// Served from those files, and a slug entries() did not name is
		// still rendered per request.
		expect((await get(PROD_PORT, '/blog/hello')).body).toContain(
			'POST_HELLO'
		);
		expect((await get(PROD_PORT, '/blog/unlisted')).body).toContain(
			'POST_UNLISTED'
		);
	});

	/* The build reads `client = 'none'` from each route's server module
	 * and builds no client entry for it: no hydration index in the
	 * manifest, where every hydrated route has one. */
	test("builds no client entry for a route with client = 'none'", async () => {
		const keys = Object.keys(
			JSON.parse(
				await readFile(
					join(root, 'start-build', 'manifest.json'),
					'utf-8'
				)
			)
		);
		const indexes = keys.filter((key) => key.endsWith('Index'));

		const forRoute = (prefix: string) =>
			indexes.filter((key) => key.startsWith(prefix));

		// Names carry a hash of the route file (fileRoutePageName).
		expect(forRoute('RouteBlogSlug')).toHaveLength(1);
		expect(forRoute('RouteReportsPeriod')).toHaveLength(1);
		expect(forRoute('RouteRead')).toEqual([]);
	});

	test('serves the route pages client bundles', async () => {
		const post = await get(PROD_PORT, '/blog/hello-world');
		/* Matched by page name rather than by directory. Which directory a
		 * React index is served from depends on configuration unrelated to
		 * routing — adding an `htmlDirectory` moves it from
		 * `/react/indexes/` to `/.absolutejs/generated/react/indexes/`,
		 * which is a separate defect (an unbundled index shipped to the
		 * browser) and not something this test should assert either way.
		 * What it is for is that the index the page points at is REACHABLE,
		 * which the status check below is. */
		const script = /src="(\/[^"]*RouteBlogSlug[^"]+\.js)"/.exec(
			post.body
		)?.[1];
		const topic = await get(PROD_PORT, '/docs/routing');
		const svelteIndex = /import\("(\/[^"]*RouteDocsTopic[^"]+\.js)"\)/.exec(
			topic.body
		)?.[1];

		/* Angular route pages hydrate through a bare `import(...)` call
		 * rather than a `src=` script, and the index is named after the
		 * route — which is what the compiler rename exists for. */
		const report = await get(PROD_PORT, '/reports/q3');
		const angularIndex =
			/import\("(\/[^"]*RouteReportsPeriod[^"]+\.js)"\)/.exec(
				report.body
			)?.[1];

		expect(script).toBeDefined();
		expect(svelteIndex).toBeDefined();
		expect(angularIndex).toBeDefined();
		expect((await get(PROD_PORT, angularIndex ?? '/missing')).status).toBe(
			200
		);
		expect((await get(PROD_PORT, script ?? '/missing')).status).toBe(200);
		expect((await get(PROD_PORT, svelteIndex ?? '/missing')).status).toBe(
			200
		);
	});
});

describe('file routes in absolute dev', () => {
	let root = '';
	let server: ReturnType<typeof spawnCli> | undefined;

	beforeAll(async () => {
		await ensureDistBuild();
		root = await createApp();
		server = spawnCli(root, ['dev', 'server.ts'], {
			ABSOLUTE_PORT: String(DEV_PORT),
			ABSOLUTE_STRICT_PORT: '1',
			NODE_ENV: 'development'
		});
		await waitFor(
			async () => (await get(DEV_PORT, '/')).status === 200,
			'the dev server'
		);
	}, 600_000);

	afterAll(async () => {
		server?.kill();
		await server?.exited;
		if (root) await rm(root, { force: true, recursive: true });
	}, 30_000);

	test('serves React and Svelte file routes with their load props', async () => {
		await expectRoutes(DEV_PORT);
	}, 60_000);

	test('a route file added while dev runs answers without a restart', async () => {
		await writeFile(
			join(root, 'react', 'routes', 'blog', 'latest.tsx'),
			`export default function Latest() {
	return (
		<html lang="en">
			<head>
				<title>Latest</title>
			</head>
			<body>
				<p>NEW_REACT_ROUTE</p>
			</body>
		</html>
	);
}
`
		);
		await writeFile(
			join(root, 'svelte', 'routes', 'fresh.svelte'),
			'<p>NEW_SVELTE_ROUTE</p>\n'
		);
		await waitFor(
			async () =>
				(await get(DEV_PORT, '/blog/latest')).body.includes(
					'NEW_REACT_ROUTE'
				),
			'the added React route'
		);
		await waitFor(
			async () =>
				(await get(DEV_PORT, '/fresh')).body.includes(
					'NEW_SVELTE_ROUTE'
				),
			'the added Svelte route'
		);
		// The static route wins over /blog/:slug for its own path only.
		expect((await get(DEV_PORT, '/blog/other')).body).toContain(
			'POST_OTHER'
		);
	}, 90_000);

	test('a removed route file stops answering', async () => {
		await rm(join(root, 'svelte', 'routes', 'fresh.svelte'));
		await waitFor(
			async () => (await get(DEV_PORT, '/fresh')).status === 404,
			'the removed route to 404'
		);
	}, 90_000);

	test('a load edit applies to the next request', async () => {
		const serverModule = join(
			root,
			'react',
			'routes',
			'blog',
			'[slug].server.ts'
		);
		const source = await Bun.file(serverModule).text();
		await writeFile(serverModule, source.replace('POST_', 'ARTICLE_'));
		await waitFor(
			async () =>
				(await get(DEV_PORT, '/blog/edit')).body.includes(
					'ARTICLE_EDIT'
				),
			'the edited load function'
		);
	}, 90_000);
});
