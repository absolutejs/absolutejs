import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Elysia } from 'elysia';
import { readAbsoluteMobileRouteGraph } from '../../../src/mobile/routeGraph';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

/* The fixtures import this instead of the framework, so the same source can
 * also be executed and compared with what was read from it. */
const PAGE = `import { Elysia } from 'elysia';
export const handleHTMLPageRequest = (path: string) => path;
export const page = (app: Elysia) => app;
`;

const project = async (files: Record<string, string>) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-route-graph-'));
	roots.push(root);
	await symlink(
		resolve(import.meta.dir, '../../../node_modules'),
		join(root, 'node_modules'),
		'junction'
	);
	await Promise.all(
		Object.entries({ 'page.ts': PAGE, ...files }).map(
			async ([name, source]) => {
				const path = join(root, name);
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, source);
			}
		)
	);

	return { entry: join(root, 'server.ts'), projectRoot: root };
};

const HEADER = `import { Elysia } from 'elysia';
import { handleHTMLPageRequest } from './page';
const view = () => handleHTMLPageRequest('/x.html');
`;
const GET = "() => handleHTMLPageRequest('/x.html')";

const patterns = (graph: ReturnType<typeof readAbsoluteMobileRouteGraph>) =>
	graph.routes.map(({ method, pattern }) => `${method} ${pattern}`).sort();

/* Every shape here is also run, and must register exactly what was read. */
const SHAPES: Record<string, Record<string, string>> = {
	'a function that returns a plugin': {
		'pages.ts': `${HEADER}export const pages = (prefix: string) => {
	const inner = new Elysia({ prefix: '/inner' });
	inner.get('/late', ${GET});

	return new Elysia().get('/made', ${GET}).use(inner);
};`,
		'server.ts': `${HEADER}import { pages } from './pages';
export const app = new Elysia({ prefix: '/v1' }).use(pages('x'));`
	},
	'a plugin array, a spread, and a default import': {
		'pages.ts': `${HEADER}const a = new Elysia().get('/a', ${GET});
const rest = [new Elysia({ prefix: 'b' }).get('/', ${GET})];
export const all = [a, ...rest];
export default new Elysia().get('/c', ${GET});`,
		'server.ts': `${HEADER}import c, { all } from './pages';
import * as pages from './pages';
export const server = new Elysia().use(all).use(c).group('/ns', (app) => app.use(pages.default));`
	},
	'a plugin that returns its app from several places': {
		'server.ts': `${HEADER}const configure = (app: Elysia) => {
	if (process.env.NEVER_SET) return app.onError(() => undefined);

	return app;
};
export const server = new Elysia().get('/', ${GET}).use(configure).get('/b', ${GET});`
	},
	'callbacks that receive the app': {
		'server.ts': `${HEADER}const register = (app: Elysia) => { app.get('/statement', ${GET}); };
const server = new Elysia({ prefix: '/r' }).use((app) => app.get('/inline', ${GET}));
register(server);
server.get('/after', ${GET});
export default server;`
	},
	'groups, guards, and edge paths': {
		'server.ts': `${HEADER}const PREFIX = '/const';
export const server = new Elysia({ prefix: PREFIX })
	.get('/', ${GET})
	.get('', ${GET})
	.get('bare', ${GET})
	.group('/g/', (app) => app.get('/x/', ${GET}).head('/h', ${GET}))
	.guard({}, (app) => app.get('/guarded', ${GET}));`
	},
	're-exports and dynamic imports': {
		'barrel.ts': `export { pages as renamed } from './pages';`,
		'lazy.ts': `${HEADER}export default new Elysia({ prefix: '/lazy' }).get('/', ${GET});`,
		'pages.ts': `${HEADER}export const pages = new Elysia().get('/renamed', ${GET});`,
		'server.ts': `${HEADER}import { renamed } from './barrel';
export const server = new Elysia().use(renamed).use(import('./lazy'));`
	}
};

describe('mobile route graph read from source', () => {
	for (const [name, files] of Object.entries(SHAPES))
		test(`matches what the app registers: ${name}`, async () => {
			const options = await project(files);
			const graph = readAbsoluteMobileRouteGraph(options);
			const loaded = await import(options.entry);
			const app: Elysia = loaded[graph.exportName ?? ''];
			if (app.modules) await app.modules;
			app.compile();
			const registered = app.routes.map(
				({ method, path }) => `${method} ${path}`
			);

			expect(graph.unresolved).toEqual([]);
			expect(graph.complete).toBe(true);
			expect(registered.length).toBeGreaterThan(0);
			expect(patterns(graph)).toEqual(registered.sort());
		});

	test('runs nothing, whatever the modules do at import', async () => {
		const graph = readAbsoluteMobileRouteGraph(
			await project({
				'db.ts': `if (!process.env.NEVER_SET) throw new Error('NEVER_SET is not set');
export const db = await connect();`,
				'server.ts': `${HEADER}import { db } from './db';
const api = new Elysia().get('/api', () => db.query());
export const server = new Elysia().use(api).get('/', ${GET});`
			})
		);

		expect(graph.complete).toBe(true);
		expect(patterns(graph)).toEqual(['GET /']);
	});

	const incomplete: Record<string, [source: string, reason: string]> = {
		'a conditional mount': [
			`const pages = new Elysia().get('/a', ${GET});
export const server = new Elysia().use(process.env.BETA ? pages : new Elysia());`,
			'page routes registered conditionally'
		],
		'a prefix from the environment': [
			`export const server = new Elysia({ prefix: process.env.BASE }).get('/a', ${GET});`,
			'an Elysia prefix computed at runtime'
		],
		'a route inside an if': [
			`export const server = new Elysia();
if (process.env.BETA) server.get('/a', ${GET});`,
			'page routes registered conditionally'
		],
		'an app made by a package': [
			`import { createApp } from 'some-package';
export const server = createApp();`,
			'the `server` export is not built from `new Elysia()` in project source'
		],
		'plugins mounted in a loop': [
			`const plugins = [new Elysia().get('/a', ${GET})];
export const server = new Elysia();
for (const plugin of plugins) server.use(plugin);`,
			'a page route whose mount could not be followed from the server export'
		]
	};
	for (const [name, [source, reason]] of Object.entries(incomplete))
		test(`says so instead of guessing: ${name}`, async () => {
			const graph = readAbsoluteMobileRouteGraph(
				await project({ 'server.ts': `${HEADER}${source}` })
			);

			expect(graph.complete).toBe(false);
			expect(graph.unresolved.map((entry) => entry.reason)).toContain(
				reason
			);
			expect(graph.unresolved[0]?.location).toMatch(/^server\.ts:\d+$/u);
		});

	const authServer = (auth: string, more = '') =>
		`${HEADER}import { auth } from '@absolutejs/auth';
${more}
export const server = new Elysia().use(${auth}).get('/', ${GET});`;
	const oidcCases: Record<string, [source: string, oidc: string]> = {
		'a config from elsewhere': [
			authServer('await auth(load())', 'declare const load: () => any;'),
			'unknown'
		],
		'a config through a variable and a spread': [
			authServer(
				'plugin',
				`const shared = { oidc: { issuer: 'x' } };
const plugin = await auth({ ...shared, push: undefined });`
			),
			'mounted'
		],
		'an unknown package, which may wrap Auth': [
			`${HEADER}import { company } from '@company/server';
export const server = new Elysia().use(company()).get('/', ${GET});`,
			'unknown'
		],
		'auth without oidc': [authServer('await auth({ getUser })'), 'missing'],
		"the app's own discovery route": [
			`${HEADER}export const server = new Elysia().get('/.well-known/openid-configuration', () => ({})).get('/', ${GET});`,
			'mounted'
		]
	};
	for (const [name, [source, oidc]] of Object.entries(oidcCases))
		test(`finds the OIDC provider: ${name}`, async () => {
			const graph = readAbsoluteMobileRouteGraph(
				await project({ 'server.ts': source })
			);

			expect<string>(graph.oidc).toBe(oidc);
			expect(graph.push).not.toBe('mounted');
		});
});
