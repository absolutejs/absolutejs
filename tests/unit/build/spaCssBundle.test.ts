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
			'PortalSpaManifest'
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
			expect(result.routeCss).toContain('.shell');
			expect(result.routeCss).toContain('.a');
			expect(result.routeCss).toContain('.b');
			expect(result.routeCss.match(/\.shared/g)).toHaveLength(1);
		}
		expect(a.routeCss.indexOf('.a')).toBeLessThan(a.routeCss.indexOf('.b'));
		expect(b.routeCss.indexOf('.b')).toBeLessThan(b.routeCss.indexOf('.a'));
		const compactPath = entries.PortalSpaCss0;
		if (!compactPath) throw Error('Missing compact artifact');
		await rm(compactPath);
		clearSpaRouteCssCaches();
		const fallback = await resolveSpaPageCss(page, '/a', 'shell fallback');
		expect(fallback.shellCss).toBe('shell fallback');
		expect(fallback.routeCss).toContain('.a');
		expect(fallback.routeCss).toContain('.b');
		await writeFile(join(root, 'B.css'), '.changed { color:purple }');
		await build();
		clearSpaRouteCssCaches();
		expect((await resolveSpaPageCss(page, '/b', '')).routeCss).toContain(
			'.changed'
		);
		expect(await resolveSpaPageCss(page, '/missing', 'shell')).toEqual({
			routeCss: '',
			shellCss: 'shell'
		});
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
		).toEqual({ routeCss: '.a { color:blue }', shellCss: shell });
	} finally {
		clearSpaRouteCssCaches();
		await rm(root, { force: true, recursive: true });
	}
});
