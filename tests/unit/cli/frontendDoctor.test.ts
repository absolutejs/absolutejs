import { afterEach, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BuildConfig } from '../../../types/build';
import { frontendChecks } from '../../../src/cli/frontendDoctor';

const projects: string[] = [];
afterEach(() => {
	for (const dir of projects.splice(0))
		rmSync(dir, { force: true, recursive: true });
});
const fixture = () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-frontend-'));
	projects.push(root);
	const put = (name: string, content = '') => {
		const file = join(root, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);

		return file;
	};
	put('package.json', '{}');
	const install = (name: string, version = '1.0.0') =>
		put(
			`node_modules/${name}/package.json`,
			JSON.stringify({ name, version })
		);
	const manifest = (entries: Record<string, string>) =>
		put('out/manifest.json', JSON.stringify(entries));
	const run = (config: BuildConfig, production = true) =>
		frontendChecks({ buildDirectory: 'out', ...config }, root, production);

	return { install, manifest, put, root, run };
};
test('production covers mixed pages, server-only pages and nested Angular sources', async () => {
	const { install, manifest, put, run } = fixture();
	for (const name of [
		'vue',
		'@vue/compiler-sfc',
		'react',
		'react-dom',
		'svelte',
		'ember-source',
		'@angular/common',
		'@angular/compiler',
		'@angular/compiler-cli',
		'@angular/core',
		'@angular/platform-browser',
		'@angular/platform-server',
		'@angular/ssr'
	])
		install(name);
	put('react/pages/Shop.mdx');
	put('react/pages/Shop.error.tsx');
	put('angular/pages/nested/Cart.ts');
	put('svelte/pages/Items.svelte');
	put('vue/pages/About.vue');
	put(
		'server.ts',
		"handleVuePageRequest({ client: 'none', pagePath: asset(manifest, 'About') });"
	);
	put('ember/pages/Story.gjs');
	put('html/pages/news.html');
	put('htmx/pages/feed.html');
	put('out/client.js');
	manifest({
		About: put('out/vue/server/about.js'),
		Cart: put('out/angular/server/cart.js'),
		CartIndex: '/client.js',
		feed: put('out/feed.html'),
		Items: put('out/svelte/server/items.js'),
		ItemsIndex: '/client.js',
		news: put('out/news.html'),
		ShopIndex: '/client.js',
		Story: put('.absolutejs/generated/ember/server/story.js')
	});
	const checks = await run({
		angularDirectory: 'angular',
		emberDirectory: 'ember',
		htmlDirectory: 'html',
		htmxDirectory: 'htmx',
		reactDirectory: 'react',
		svelteDirectory: 'svelte',
		vueDirectory: 'vue'
	});
	expect(checks.filter((check) => check.status !== 'ok')).toEqual([]);
	expect(checks).toContainEqual(
		expect.objectContaining({ label: 'Production frontend' })
	);
});
test('checks versions without loading installed code or requiring a development build', async () => {
	const { install, put, run } = fixture();
	put('react/pages/Home.jsx');
	put(
		'node_modules/@absolutejs/absolute/package.json',
		JSON.stringify({ peerDependencies: { react: '^19.0.0' } })
	);
	install('react', '18.0.0');
	install('react-dom', '19.0.0');
	put('vue/pages/Home.vue');
	install('vue');
	const labels = (
		await run({ reactDirectory: 'react', vueDirectory: 'vue' }, false)
	).map((check) => check.label);
	expect(labels).toContain('react dependency react');
	expect(labels).toContain('react versions');
	expect(labels).toContain('Vue compiler');
	expect(labels).toContain('Page manifest collision');
	expect(labels).not.toContain('Production manifest');
});
test('uses the file router for hydration and honors server-only exports', async () => {
	const { install, manifest, put, run } = fixture();
	install('react');
	install('react-dom');
	put('react/routes/index.tsx');
	manifest({});
	const config: BuildConfig = { fileRoutes: true, reactDirectory: 'react' };
	expect(await run(config)).toContainEqual(
		expect.objectContaining({
			label: expect.stringContaining('react hydration Route'),
			status: 'fail'
		})
	);
	put('react/routes/index.server.ts', "export const client = 'none';");
	expect(
		(await run(config)).filter((check) => check.status === 'fail')
	).toEqual([]);
});
test('reports missing SSR exclusions, private hydration and dev-only URLs', async () => {
	const { install, manifest, put, run } = fixture();
	install('svelte');
	put('app/pages/Home.svelte');
	const config: BuildConfig = { svelteDirectory: 'app' };
	put('out/svelte/server/leak.js');
	manifest({
		Home: put('out/public.js'),
		HomeIndex: '/svelte/server/leak.js'
	});
	const checks = await run(config);
	expect(checks).toContainEqual(
		expect.objectContaining({ label: 'svelte server Home', status: 'fail' })
	);
	expect(checks).toContainEqual(
		expect.objectContaining({
			label: 'svelte hydration HomeIndex',
			status: 'fail'
		})
	);
	put('out/@src/main.js');
	manifest({
		Home: put('out/svelte/server/home.js'),
		HomeIndex: '/@src/main.js'
	});
	expect(await run(config)).toContainEqual(
		expect.objectContaining({
			label: 'svelte hydration HomeIndex',
			status: 'fail'
		})
	);
});
test('traces HTML, stylesheets and cyclic imports to a missing lazy chunk', async () => {
	const { manifest, put, run } = fixture();
	put('html/pages/index.html');
	manifest({
		index: put(
			'out/page.html',
			'<link rel="stylesheet" href="/style.css?v=1"><script src="/boot.js"></script><script src="https://cdn.example/app.js"></script>'
		)
	});
	put('out/boot.js', 'import "./js/entry.js"');
	put('out/js/entry.js', 'import "../boot.js"; import("./lazy.js");');
	const config: BuildConfig = { htmlDirectory: 'html' };
	expect(await run(config)).toContainEqual(
		expect.objectContaining({
			detail: expect.stringContaining('2 missing'),
			label: 'Browser dependencies'
		})
	);
	put('out/style.css');
	put('out/js/lazy.js');
	expect(
		(await run(config)).filter((check) => check.status !== 'ok')
	).toEqual([]);
	put('out/build-outputs.json', '["orphan.js"]');
	expect(await run(config)).toContainEqual(
		expect.objectContaining({ label: 'Production outputs', status: 'fail' })
	);
});
test('rejects unsafe paths and malformed manifests without printing their data', async () => {
	const { manifest, put, root, run } = fixture();
	expect(await run({})).toEqual([]);
	expect(await run({ htmlDirectory: '../private' })).toContainEqual(
		expect.objectContaining({ label: 'html pages', status: 'fail' })
	);
	put('html/pages/item.html');
	const config: BuildConfig = { htmlDirectory: 'html' };
	expect(await run(config)).toContainEqual(
		expect.objectContaining({
			label: 'Production manifest',
			status: 'fail'
		})
	);
	put('out/manifest.json', 'secret material');
	const checks = await run(config);
	expect(checks).toContainEqual(
		expect.objectContaining({
			label: 'Production manifest',
			status: 'fail'
		})
	);
	expect(JSON.stringify(checks)).not.toContain('secret material');
	const target = put('private/secret.html');
	const link = join(root, 'out', 'item.html');
	symlinkSync(target, link);
	manifest({ item: link });
	expect(await run(config)).toContainEqual(
		expect.objectContaining({ label: 'html page item', status: 'fail' })
	);
});
