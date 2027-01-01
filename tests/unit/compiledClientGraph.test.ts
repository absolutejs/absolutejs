import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareCompiledClientGraph } from '../../src/build/compiledClientGraph';
import { createClientAssetArchive } from '../../src/runtime/clientAssetArchive';

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { force: true, recursive: true }))
	);
});
const temporary = async () => {
	const path = await mkdtemp(join(tmpdir(), 'absolute-graph-'));
	directories.push(path);

	return path;
};
const build = async (vendor: string) => {
	const directory = await temporary();
	await mkdir(join(directory, 'vue/indexes'), { recursive: true });
	await mkdir(join(directory, 'vue/vendor'), { recursive: true });
	await Bun.write(
		join(directory, 'vue/indexes/Home.js'),
		'export const load = () => import("../../chunk-lazy.js");'
	);
	await Bun.write(
		join(directory, 'chunk-lazy.js'),
		'import { value } from "/vue/vendor/vue.js"; export { value };'
	);
	await Bun.write(
		join(directory, 'vue/vendor/vue.js'),
		`export const value = ${JSON.stringify(vendor)};`
	);
	await Bun.write(join(directory, 'server.js'), 'SECRET');
	await Bun.write(
		join(directory, 'manifest.json'),
		JSON.stringify({
			Home: join(directory, 'server.js'),
			HomeIndex: '/vue/indexes/Home.js'
		})
	);
	const id = prepareCompiledClientGraph(directory, 'server.js');
	const prefix = `/_absolute/assets/${id}`;
	const assets: Record<string, string> = {};
	for (const file of [
		'vue/indexes/Home.js',
		'chunk-lazy.js',
		'vue/vendor/vue.js'
	])
		assets[`${prefix}/${file}`] = join(directory, prefix.slice(1), file);

	return { assets, directory, id, prefix };
};

test('vendor-only changes get a new complete graph and keep server files private', async () => {
	const a = await build('old');
	const b = await build('new');
	expect(a.id).not.toBe(b.id);
	const manifest = JSON.parse(
		await readFile(join(a.directory, 'manifest.json'), 'utf8')
	);
	expect(manifest.HomeIndex).toBe(`${a.prefix}/vue/indexes/Home.js`);
	expect(manifest.Home).toBe(join(a.directory, 'server.js'));
	expect(
		await Bun.file(
			join(a.directory, a.prefix.slice(1), 'server.js')
		).exists()
	).toBe(false);
	expect(
		await Bun.file(
			join(a.directory, a.prefix.slice(1), 'chunk-lazy.js')
		).text()
	).toContain(`${a.prefix}/vue/vendor/vue.js`);
});

test('a new server serves the prior graph from disk and rejects traversal and metadata', async () => {
	const archive = await temporary();
	const a = await build('old');
	const b = await build('new');
	await createClientAssetArchive(a.assets, archive, 1000);
	const retained = await createClientAssetArchive(b.assets, archive, 2000);
	expect(
		await (await retained(`${a.prefix}/vue/vendor/vue.js`))?.text()
	).toContain('"old"');
	expect(
		await (await retained(`${b.prefix}/vue/vendor/vue.js`))?.text()
	).toContain('"new"');
	for (const path of [
		`${a.prefix}/../graph.json`,
		`${a.prefix}/graph.json`,
		'/server.js',
		`${a.prefix}/server.js`,
		`${a.prefix}/%2e%2e/graph.json`
	])
		expect(await retained(path)).toBeUndefined();
});

test('rapid deployments retain every graph within the grace period and byte budget', async () => {
	const archive = await temporary();
	const graphs = [];
	for (let i = 0; i < 6; i++) {
		const graph = await build(String(i));
		graphs.push(graph);
		await createClientAssetArchive(graph.assets, archive, 1000 + i);
	}
	const [oldest, previous] = graphs;
	const latest = graphs.at(-1);
	if (!oldest || !previous || !latest) throw new Error('Missing test graphs');
	const retained = await createClientAssetArchive(
		latest.assets,
		archive,
		2000
	);
	expect(await retained(`${oldest.prefix}/chunk-lazy.js`)).toBeDefined();
	for (const graph of graphs) {
		expect(
			await (await retained(`${graph.prefix}/chunk-lazy.js`))?.text()
		).toContain(`${graph.prefix}/vue/vendor/vue.js`);
		expect(
			await retained(`${graph.prefix}/vue/vendor/vue.js`)
		).toBeDefined();
	}
	expect(await retained(`${previous.prefix}/chunk-lazy.js`)).toBeDefined();
	const expired = await createClientAssetArchive(
		latest.assets,
		archive,
		8 * 86400000
	);
	expect(await expired(`${previous.prefix}/chunk-lazy.js`)).toBeUndefined();
	expect(await expired(`${latest.prefix}/chunk-lazy.js`)).toBeDefined();
});

test('does not retain transitive server chunks, maps, metadata or unrelated runtime scripts', async () => {
	const directory = await temporary();
	await mkdir(join(directory, 'vue'), { recursive: true });
	await Bun.write(
		join(directory, 'vue/Home.js'),
		'export { secret } from "./chunk-private.js";'
	);
	await Bun.write(
		join(directory, 'vue/chunk-private.js'),
		'export const secret = "PRIVATE";'
	);
	await Bun.write(join(directory, 'private.js'), 'PRIVATE');
	await Bun.write(join(directory, 'chunk-client.js.map'), 'PRIVATE SOURCE');
	await Bun.write(
		join(directory, 'chunk-client.js'),
		'export const value = 1;'
	);
	await Bun.write(
		join(directory, 'manifest.json'),
		JSON.stringify({
			Home: join(directory, 'vue/Home.js'),
			HomeIndex: '/chunk-client.js'
		})
	);
	const id = prepareCompiledClientGraph(directory, 'server.js');
	for (const path of [
		'vue/Home.js',
		'vue/chunk-private.js',
		'private.js',
		'chunk-client.js.map',
		'manifest.json'
	]) {
		expect(
			await Bun.file(
				join(directory, '_absolute/assets', id, path)
			).exists()
		).toBe(false);
	}
	expect(
		await Bun.file(
			join(directory, '_absolute/assets', id, 'chunk-client.js')
		).exists()
	).toBe(true);
});

test('worker URL constructors stay in the graph without rewriting example text or comments', async () => {
	const directory = await temporary();
	await Bun.write(
		join(directory, 'task.hash.js'),
		'self.postMessage("ready");'
	);
	const example = `new URL('/task.hash.js', import.meta.url)`;
	await Bun.write(
		join(directory, 'chunk-client.js'),
		`export const worker = new URL('/task.hash.js', import.meta.url);\nexport const example = ${JSON.stringify(example)};\n// ${example}`
	);
	await Bun.write(
		join(directory, 'manifest.json'),
		JSON.stringify({ HomeIndex: '/chunk-client.js' })
	);
	const id = prepareCompiledClientGraph(directory, 'server.js');
	const content = await Bun.file(
		join(directory, '_absolute/assets', id, 'chunk-client.js')
	).text();
	expect(content).toContain(
		`new URL("/_absolute/assets/${id}/task.hash.js", import.meta.url)`
	);
	expect(content).toContain(
		`export const example = ${JSON.stringify(example)};`
	);
	expect(content).toContain(`// ${example}`);
	expect(
		await Bun.file(
			join(directory, '_absolute/assets', id, 'task.hash.js')
		).exists()
	).toBe(true);
});

test('a long-running release gets its grace period when replaced, including rollback', async () => {
	const archive = await temporary();
	const first = await build('long running');
	const second = await build('replacement');
	const day = 86400000;
	await createClientAssetArchive(first.assets, archive, 0);
	const replacement = await createClientAssetArchive(
		second.assets,
		archive,
		30 * day
	);
	expect(await replacement(`${first.prefix}/chunk-lazy.js`)).toBeDefined();
	const stillRetained = await createClientAssetArchive(
		second.assets,
		archive,
		36 * day
	);
	expect(await stillRetained(`${first.prefix}/chunk-lazy.js`)).toBeDefined();
	const rollback = await createClientAssetArchive(
		first.assets,
		archive,
		36 * day
	);
	expect(await rollback(`${first.prefix}/chunk-lazy.js`)).toBeDefined();
	const forwardAgain = await createClientAssetArchive(
		second.assets,
		archive,
		40 * day
	);
	expect(await forwardAgain(`${first.prefix}/chunk-lazy.js`)).toBeDefined();
	const expired = await createClientAssetArchive(
		second.assets,
		archive,
		48 * day
	);
	expect(await expired(`${first.prefix}/chunk-lazy.js`)).toBeUndefined();
});

test('byte pressure is explicit and does not silently impose a deployment count limit', async () => {
	const archive = await temporary();
	const first = await build('first');
	const second = await build('second');
	const limit =
		Math.max(
			...[first, second].map((graph) =>
				Object.values(graph.assets).reduce(
					(total, file) => total + Bun.file(file).size,
					0
				)
			)
		) + 1;
	const saved = process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES;
	const { warn } = console;
	const warnings: string[] = [];
	try {
		process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES = String(limit);
		console.warn = (...args: unknown[]) => {
			warnings.push(args.join(' '));
		};
		await createClientAssetArchive(first.assets, archive, 1000);
		const retained = await createClientAssetArchive(
			second.assets,
			archive,
			2000
		);
		expect(await retained(`${first.prefix}/chunk-lazy.js`)).toBeUndefined();
		expect(await retained(`${second.prefix}/chunk-lazy.js`)).toBeDefined();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(first.id);
		expect(warnings[0]).toContain('byte limit');
	} finally {
		console.warn = warn;
		if (saved === undefined)
			delete process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES;
		else process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES = saved;
	}
});

test('invalid archive budgets and an oversized current graph preserve the previous archive', async () => {
	const archive = await temporary();
	const first = await build('first');
	const second = await build('second');
	const saved = process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES;
	await createClientAssetArchive(first.assets, archive, 1000);
	try {
		for (const value of ['0', '-1', 'NaN', '1.5', 'Infinity']) {
			process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES = value;
			await expect(
				createClientAssetArchive(second.assets, archive, 2000)
			).rejects.toThrow('positive safe integer');
		}
		process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES = '1';
		await expect(
			createClientAssetArchive(second.assets, archive, 2000)
		).rejects.toThrow('archive limits');
		expect(
			await Bun.file(
				join(archive, first.id, 'files/chunk-lazy.js')
			).exists()
		).toBe(true);
		expect(
			await Bun.file(join(archive, second.id, 'graph.json')).exists()
		).toBe(false);
	} finally {
		if (saved === undefined)
			delete process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES;
		else process.env.ABSOLUTE_ASSET_ARCHIVE_MAX_BYTES = saved;
	}
});

test('compiled URL rewrites preserve private source locations after imports and URL constructors', async () => {
	const { TraceMap, originalPositionFor } = await import(
		'@jridgewell/trace-mapping'
	);
	const { rename } = await import('node:fs/promises');
	const root = await temporary();
	const directory = join(root, 'dist');
	const maps = join(root, 'sourcemaps');
	await mkdir(join(directory, 'vue/indexes'), { recursive: true });
	await mkdir(join(directory, 'vue/vendor'), { recursive: true });
	await mkdir(maps);
	const input = join(root, 'entry.ts');
	await Bun.write(
		input,
		'import {value} from "/vue/vendor/example.js";\nexport function failure(){\n throw new Error("target-marker");\n}\nexport const asset=new URL("/vue/vendor/example.js",import.meta.url);\nexport const load=()=>import("/vue/vendor/example.js");\nexport const last=value+"final-marker";\n'
	);
	const built = await Bun.build({
		entrypoints: [input],
		minify: true,
		outdir: join(directory, 'vue/indexes'),
		// A plugin, not `external`: on Windows Bun reads `/vue/…` as a
		// path on the current drive and fails to resolve it first.
		plugins: [
			{
				name: 'vendor-external',
				setup(pluginBuild) {
					pluginBuild.onResolve(
						{ filter: /^\/vue\/vendor\// },
						(args) => ({
							external: true,
							path: args.path
						})
					);
				}
			}
		],
		sourcemap: 'external',
		target: 'browser'
	});
	expect(built.success).toBe(true);
	await Bun.write(
		join(directory, 'vue/vendor/example.js'),
		'export const value=1;'
	);
	await Bun.write(join(directory, 'server.js'), 'export {};');
	await Bun.write(
		join(directory, 'manifest.json'),
		JSON.stringify({
			Page: join(directory, 'server.js'),
			PageIndex: '/vue/indexes/entry.js'
		})
	);
	await rename(
		join(directory, 'vue/indexes/entry.js.map'),
		join(maps, 'entry.js.map')
	);
	const before = await Bun.file(
		join(directory, 'vue/indexes/entry.js')
	).text();
	const oldMap = new TraceMap(
		await Bun.file(join(maps, 'entry.js.map')).json()
	);
	const position = (source: string, marker: string) => {
		const offset = source.indexOf(marker);
		expect(offset).toBeGreaterThanOrEqual(0);
		const prefix = source.slice(0, offset);

		return {
			column: prefix.length - (prefix.lastIndexOf('\n') + 1),
			line: prefix.split('\n').length
		};
	};
	const id = prepareCompiledClientGraph(
		directory,
		'server.js',
		undefined,
		maps
	);
	const after = await Bun.file(
		join(directory, '_absolute/assets', id, 'vue/indexes/entry.js')
	).text();
	const newMap = new TraceMap(
		await Bun.file(join(maps, 'entry.js.map')).json()
	);
	expect(position(after, 'target-marker').column).toBeGreaterThan(
		position(before, 'target-marker').column
	);
	expect(
		originalPositionFor(newMap, position(after, 'target-marker'))
	).toEqual(originalPositionFor(oldMap, position(before, 'target-marker')));
	expect(
		originalPositionFor(newMap, position(after, 'target-marker')).line
	).toBe(3);
	expect(
		originalPositionFor(newMap, position(after, 'final-marker'))
	).toEqual(originalPositionFor(oldMap, position(before, 'final-marker')));
	expect(
		originalPositionFor(newMap, position(after, 'final-marker')).line
	).toBe(7);
	expect(
		await Bun.file(
			join(directory, '_absolute/assets', id, 'vue/indexes/entry.js.map')
		).exists()
	).toBe(false);
});

test('generated browser indexes share the versioned runtime with page chunks', async () => {
	const directory = await temporary();
	const root = '.absolutejs/generated';
	const vendor = '/vue/vendor/vue.js';
	const entry = `${root}/vue/indexes/pages/Home.js`;
	const excluded = [
		`${root}/vue/indexes/Other.js`,
		`${root}/vue/indexes/server/private.js`,
		`${root}/vue/indexes/.private.js`,
		`${root}/vue/server/private.js`,
		`${root}/vue/indexes/Home.js.map`,
		'.absolutejs/metadata.js'
	];
	const manifest: Record<string, string> = { HomeIndex: `/${entry}` };
	for (const file of excluded) {
		await Bun.write(join(directory, file), 'private');
		if (!file.endsWith('Other.js')) manifest[file] = `/${file}`;
	}
	await Bun.write(join(directory, 'manifest.json'), JSON.stringify(manifest));
	await Bun.write(join(directory, vendor), 'export const runtime = {};');
	const source = 'import { runtime } from "/vue/vendor/vue.js";';
	await Bun.write(join(directory, entry), source);
	await Bun.write(join(directory, 'chunk-page.js'), source);
	const id = prepareCompiledClientGraph(directory, 'server.js');
	const prefix = `/_absolute/assets/${id}`;
	const updated = await Bun.file(join(directory, 'manifest.json')).json();
	expect(updated.HomeIndex).toBe(`${prefix}/${entry}`);
	for (const file of [entry, 'chunk-page.js']) {
		for (const base of ['', prefix])
			expect(
				await Bun.file(join(directory, base, file)).text()
			).toContain(prefix + vendor);
	}
	for (const file of excluded)
		expect(await Bun.file(join(directory, prefix, file)).exists()).toBe(
			false
		);
});

test('nested asset batches publish complete files and drain failed writes before cleanup', async () => {
	const root = await temporary();
	const base = `/_absolute/assets/${'a'.repeat(64)}`;
	const file = join(root, 'input');
	await Bun.write(file, 'from disk');
	const peers = Object.fromEntries(
		Array.from({ length: 11 }, (_, i) => [
			`${base}/chunks/${i}.js`,
			new Blob([String(i)])
		])
	);
	const lookup = await createClientAssetArchive(
		{ ...peers, [`${base}/nested/path/index.js`]: file },
		root
	);
	for (const [url, blob] of Object.entries(peers))
		expect(await (await lookup(url))?.text()).toBe(await blob.text());
	expect(await (await lookup(`${base}/nested/path/index.js`))?.text()).toBe(
		'from disk'
	);
	const before = (await readdir(root)).sort();
	const next = `/_absolute/assets/${'b'.repeat(64)}`;
	await expect(
		createClientAssetArchive(
			{
				[`${next}/file`]: new Blob(['conflict']),
				[`${next}/file/child`]: new Blob(['child']),
				[`${next}/other/deep/sibling`]: new Blob(['sibling'])
			},
			root
		)
	).rejects.toThrow();
	expect((await readdir(root)).sort()).toEqual(before);
	expect(await (await lookup(`${base}/chunks/10.js`))?.text()).toBe('10');
});
