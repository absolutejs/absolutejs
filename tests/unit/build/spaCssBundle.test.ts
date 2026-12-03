import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { writeSpaSideManifests } from '../../../src/build/spaSideManifests';
import {
	clearSpaRouteCssCaches,
	resolveSpaPageCss
} from '../../../src/utils/spaRouteCss';

test('combined artifacts retain every route, active ordering, shell and cache invalidation', async () => {
	const root = await mkdtemp(join(tmpdir(), 'spa-compact-'));
	try {
		const shared = '.shared { color:red }';
		await writeFile(
			join(root, 'Portal.css'),
			`.shell { display:grid }\n${shared}`
		);
		await writeFile(join(root, 'A.css'), `.a { color:blue }\n${shared}`);
		await writeFile(join(root, 'B.css'), `.b { color:green }\n${shared}`);
		const sources = new Map([
			[
				join(root, 'Portal.vue'),
				[
					{ importPath: './A.vue', path: '/a' },
					{ importPath: './B.vue', path: '/b' }
				]
			]
		]);
		const build = () =>
			writeSpaSideManifests(sources, (name) => join(root, `${name}.js`));
		const entries = await build();
		expect(Object.keys(entries).sort()).toEqual([
			'PortalSpaCss0',
			'PortalSpaCss1',
			'PortalSpaInitialCss0',
			'PortalSpaInitialCss1',
			'PortalSpaManifest',
			'PortalSpaRuntimeCss'
		]);
		for (const path of Object.values(entries))
			expect((await readFile(path, 'utf8')).length).toBeGreaterThan(0);
		const page = join(root, 'Portal.js');
		const a = await resolveSpaPageCss(
			page,
			'https://example.test/a',
			'SHELL ALREADY INCLUDED'
		);
		const b = await resolveSpaPageCss(page, '/b', 'SHELL ALREADY INCLUDED');
		for (const result of [a, b]) {
			expect(result.shellCss).toBe('');
			expect(result.routeCss).toBe('');
			expect(result.runtimeCss).toContain('type="application/json"');
		}
		expect(a.runtimeCss?.split('<script')[0]).toContain('.a');
		expect(a.runtimeCss?.split('<script')[0]).not.toContain('.b');
		expect(b.runtimeCss?.split('<script')[0]).toContain('.b');
		expect(b.runtimeCss?.split('<script')[0]).not.toContain('.a');
		const runtimePath = entries.PortalSpaRuntimeCss;
		if (!runtimePath) throw Error('Missing runtime artifact');
		await rm(runtimePath);
		clearSpaRouteCssCaches();
		const fallback = await resolveSpaPageCss(page, '/a', 'shell fallback');
		expect(fallback.runtimeCss).toBeUndefined();
		expect(fallback.routeCss).toContain('.a');
		expect(fallback.routeCss).toContain('.b');
		const compactPath = entries.PortalSpaCss0;
		if (!compactPath) throw Error('Missing compact artifact');
		await rm(compactPath);
		clearSpaRouteCssCaches();
		const legacy = await resolveSpaPageCss(page, '/a', 'shell fallback');
		expect(legacy.shellCss).toBe('shell fallback');
		expect(legacy.routeCss).toContain('.a');
		expect(legacy.routeCss).toContain('.b');
		await writeFile(join(root, 'B.css'), '.changed { color:purple }');
		await build();
		clearSpaRouteCssCaches();
		expect((await resolveSpaPageCss(page, '/b', '')).runtimeCss).toContain(
			'.changed'
		);
		const alias = await resolveSpaPageCss(page, '/unlisted-alias', 'shell');
		expect(alias.runtimeCss).toBeUndefined();
		expect(alias.routeCss).toContain('.a');
		expect(alias.routeCss).toContain('.changed');
	} finally {
		clearSpaRouteCssCaches();
		await rm(root, { force: true, recursive: true });
	}
});

test('namespace sheets retain separate shell and legacy child stylesheet behavior', async () => {
	const root = await mkdtemp(join(tmpdir(), 'spa-namespace-'));
	try {
		const shell =
			'@namespace svg url(http://example.com/svg); svg|a { color:red }';
		await writeFile(join(root, 'Portal.css'), shell);
		await writeFile(join(root, 'A.css'), '.a { color:blue }');
		await writeSpaSideManifests(
			new Map([
				[
					join(root, 'Portal.vue'),
					[{ importPath: './A.vue', path: '/a' }]
				]
			]),
			(name) => join(root, `${name}.js`)
		);
		expect(
			await resolveSpaPageCss(join(root, 'Portal.js'), '/a', shell)
		).toEqual({
			routeCss: '.a { color:blue }',
			runtimeCss: undefined,
			shellCss: shell
		});
	} finally {
		clearSpaRouteCssCaches();
		await rm(root, { force: true, recursive: true });
	}
});

test('runtime CSS escapes inert JSON and falls back for HMR, parameter ambiguity and missing initial artifacts', async () => {
	const root = await mkdtemp(join(tmpdir(), 'spa-runtime-fallback-'));
	const previousEnv = process.env.NODE_ENV;
	try {
		await writeFile(join(root, 'Portal.css'), '.shell { color:red }');
		await writeFile(
			join(root, 'A.css'),
			'.a::after { content:"</script><script>bad()</script>" }'
		);
		await writeFile(join(root, 'B.css'), '.b { color:blue }');
		const entries = await writeSpaSideManifests(
			new Map([
				[
					join(root, 'Portal.vue'),
					[
						{ importPath: './A.vue', path: '/a' },
						{ importPath: './B.vue', path: '/:id' }
					]
				]
			]),
			(name) => join(root, `${name}.js`)
		);
		const page = join(root, 'Portal.js');
		const literal = await resolveSpaPageCss(page, '/a', 'shell');
		expect(literal.runtimeCss?.match(/<script/g)).toHaveLength(2); // one inside the CSS string, one inert payload
		expect(literal.runtimeCss).toContain('\\u003c/script>');
		expect(
			(await resolveSpaPageCss(page, '/b', 'shell')).runtimeCss
		).toBeUndefined();
		process.env.NODE_ENV = 'development';
		const hot = await resolveSpaPageCss(page, '/a', 'shell');
		expect(hot.runtimeCss).toBeUndefined();
		expect(hot.routeCss).toContain('.b');
		process.env.NODE_ENV = previousEnv;
		const initial = entries.PortalSpaInitialCss0;
		if (!initial) throw Error('Missing initial CSS');
		await rm(initial);
		clearSpaRouteCssCaches();
		const fallback = await resolveSpaPageCss(page, '/a', 'shell');
		expect(fallback.runtimeCss).toBeUndefined();
		expect(fallback.routeCss).toContain('.b');
	} finally {
		if (previousEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previousEnv;
		clearSpaRouteCssCaches();
		await rm(root, { force: true, recursive: true });
	}
});

test('standalone route prefixes do not disable active CSS, while real nested routes retain fallback', async () => {
	const root = await mkdtemp(join(tmpdir(), 'spa-prefix-'));
	try {
		await writeFile(join(root, 'Portal.css'), '.shell { color:red }');
		await writeFile(join(root, 'A.css'), '.a { color:blue }');
		await writeFile(join(root, 'B.css'), '.b { color:green }');
		await writeSpaSideManifests(
			new Map([
				[
					join(root, 'Portal.vue'),
					[
						{ importPath: './A.vue', path: '/portal' },
						{ importPath: './B.vue', path: '/portal/ai' },
						{
							importPath: './B.vue',
							nested: true as const,
							path: '/layout/child'
						}
					]
				]
			]),
			(name) => join(root, `${name}.js`)
		);
		const page = join(root, 'Portal.js');
		const active = await resolveSpaPageCss(page, '/portal/ai', 'shell');
		expect(active.runtimeCss?.split('<script')[0]).toContain('.b');
		expect(active.runtimeCss?.split('<script')[0]).not.toContain('.a');
		const nested = await resolveSpaPageCss(page, '/layout/child', 'shell');
		expect(nested.runtimeCss).toBeUndefined();
		expect(nested.routeCss).toContain('.a');
		expect(nested.routeCss).toContain('.b');
	} finally {
		clearSpaRouteCssCaches();
		await rm(root, { force: true, recursive: true });
	}
});
