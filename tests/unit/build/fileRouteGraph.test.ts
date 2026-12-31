import type { BuildConfig } from '../../../types/build';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncFileRoutes } from '../../../src/build/fileRoutes';

const files: Record<string, string> = {
	'angular/routes/ng.ts': '',
	'html/routes/plain.html': '',
	'htmx/routes/fragment.html': '',
	'react/routes/index.server.ts':
		'export const actions = { save: defineAction(t.Object({}), () => ({})) };',
	'react/routes/index.tsx': '',
	'react/routes/layout.server.ts': '',
	'react/routes/layout.tsx': '',
	'react/routes/shop/[[item]].server.ts':
		'export const action = defineAction(t.Object({}), () => ({}));',
	'react/routes/shop/[[item]].tsx': '',
	'react/routes/shop/layout.server.ts': '',
	'react/routes/shop/layout.tsx': '',
	'svelte/routes/docs/[...rest].svelte': '',
	'vue/routes/account.server.ts': "export const client = 'none';",
	'vue/routes/account.vue': ''
};
const config: BuildConfig = {
	angularDirectory: 'angular',
	fileRoutes: true,
	htmlDirectory: 'html',
	htmxDirectory: 'htmx',
	reactDirectory: 'react',
	svelteDirectory: 'svelte',
	vueDirectory: 'vue'
};
const roots: string[] = [];
afterEach(() => {
	syncFileRoutes({});
	for (const root of roots.splice(0))
		rmSync(root, { force: true, recursive: true });
});
const project = async (entries = Object.entries(files)) => {
	const root = mkdtempSync(join(tmpdir(), 'route-graph-'));
	roots.push(root);
	for (const [path, text] of entries) await Bun.write(join(root, path), text);
	const result = syncFileRoutes(config, root);
	if (!result) throw Error('Missing file route scan');
	expect(result.problems).toEqual([]);

	return { ...result, root };
};

test('page and POST order and runtime imports match the generated route module', async () => {
	const { graph, output } = await project();
	const code = readFileSync(output, 'utf8');
	// The action capture records also carry paths. Compare GETs only
	// against routeTree and verify POST registrations separately below.
	const tree = code.slice(0, code.indexOf('export const routeActions'));
	const paths = [...tree.matchAll(/\bpath: '([^']+)'/g)].map(
		(match) => match[1] ?? ''
	);
	const posts = [...code.matchAll(/\.post\('([^']+)'/g)].map(
		(match) => match[1] ?? ''
	);
	expect(graph.pages.map((page) => page.path)).toEqual(paths);
	expect(graph.pages).toHaveLength(8);
	expect(graph.actions.map((action) => action.path)).toEqual(posts);
	expect(posts).toEqual(['/_save', '/shop', '/shop/:item']);
	expect(graph.actions.map((action) => action.binding)).toEqual([
		'actions.save',
		'action',
		'action'
	]);
	const imports = new Bun.Transpiler({ loader: 'ts' })
		.scanImports(code)
		.map((entry) => entry.path)
		.filter((path) => path.startsWith('.'));
	expect(
		graph.modules.flatMap((module) => module.specifier ?? []).sort()
	).toEqual([...new Set(imports)].sort());
	const shop = graph.pages.filter((page) => page.path.startsWith('/shop'));
	expect(new Set(shop.map((page) => page.id)).size).toBe(2);
	expect(new Set(shop.map((page) => page.page)).size).toBe(1);
	expect(shop[0]?.guards).toEqual([
		'module:react/routes/layout.server.ts',
		'module:react/routes/shop/layout.server.ts'
	]);
	expect(shop[0]?.layoutScopes).toEqual(['/', '/shop']);
	expect(shop[0]?.typePath).toBe('/shop/:item?');
	expect(
		graph.pages.find((page) => page.framework === 'svelte')
	).toMatchObject({
		catchAll: 'rest',
		path: '/docs/*',
		typePath: '/docs/:rest'
	});
	expect(
		graph.pages.find((page) => page.framework === 'vue')?.serverOnly
	).toBe(true);
});

test('snapshots survive relocation, reverse discovery and subsequent scans', async () => {
	const first = await project();
	const snapshot = JSON.stringify(first.graph);
	expect(snapshot).not.toContain(first.root);
	expect(syncFileRoutes(config, first.root)?.written).toBe(false);
	const second = await project(Object.entries(files).reverse());
	expect(JSON.stringify(second.graph)).toBe(snapshot);
	first.routes
		.find((route) => route.path === '/shop')
		?.layoutScopes?.reverse();
	expect(JSON.stringify(first.graph)).toBe(snapshot);
	const empty = await project([]);
	expect(empty.graph).toEqual({
		actions: [],
		modules: [],
		pages: [],
		schema: 1
	});
	expect(syncFileRoutes({}, empty.root)).toBeUndefined();
});
