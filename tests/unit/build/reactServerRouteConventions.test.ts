import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileRoutePageName } from '../../../src/build/fileRoutes';
import { reactServerRouteConventions } from '../../../src/build/reactServerRouteConventions';

const roots: string[] = [];

const makeProject = async (files: Record<string, string>) => {
	const root = await mkdtemp(join(tmpdir(), 'absolutejs-rsc-conventions-'));
	roots.push(root);
	await Promise.all(
		Object.entries(files).map(([path, contents]) =>
			Bun.write(join(root, path), contents)
		)
	);

	return root;
};

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

const toPosix = (path: string) => path.split(sep).join('/');

describe('reactServerRouteConventions', () => {
	test('points each route and folder at the bundle its convention became', async () => {
		const root = await makeProject({
			'rsc/routes/blog/[slug].tsx': '',
			'rsc/routes/blog/not-found.tsx': '',
			'rsc/routes/error.tsx': '',
			'rsc/routes/index.tsx': ''
		});
		const routeRoot = join(root, 'rsc', 'routes');
		const outputs: Record<string, string> = {
			[join(routeRoot, 'blog', 'not-found.tsx')]:
				'/build/blog-not-found.js',
			[join(routeRoot, 'error.tsx')]: '/build/error.js'
		};
		const { entry, problems } = await reactServerRouteConventions(
			routeRoot,
			outputs
		);
		const post = fileRoutePageName('react-server', 'blog/[slug].tsx');
		const home = fileRoutePageName('react-server', 'index.tsx');

		expect(problems).toEqual([]);
		expect(entry?.routes?.[post]).toEqual({
			error: '/build/error.js',
			notFound: '/build/blog-not-found.js'
		});
		expect(entry?.routes?.[home]).toEqual({ error: '/build/error.js' });
		expect(entry?.folders).toEqual([
			{ notFound: '/build/blog-not-found.js', path: '/blog' }
		]);
	});

	test('leaves out a convention the pass did not build', async () => {
		const root = await makeProject({
			'rsc/routes/index.tsx': '',
			'rsc/routes/not-found.tsx': ''
		});
		const { entry } = await reactServerRouteConventions(
			join(root, 'rsc', 'routes'),
			{}
		);

		expect(entry).toBeUndefined();
	});

	test('reports a loading convention, which is not built for server components', async () => {
		const root = await makeProject({
			'rsc/routes/dashboard/index.tsx': '',
			'rsc/routes/dashboard/loading.tsx': ''
		});
		const cwd = process.cwd();
		process.chdir(root);
		try {
			const { problems } = await reactServerRouteConventions(
				join(root, 'rsc', 'routes'),
				{}
			);

			expect(problems).toHaveLength(1);
			expect(problems[0]).toStartWith(
				`${toPosix(relative(root, join(root, 'rsc', 'routes', 'dashboard', 'loading.tsx')))}: \`loading\` is not built`
			);
		} finally {
			process.chdir(cwd);
		}
	});

	test('nothing without a route folder', async () => {
		expect(await reactServerRouteConventions(undefined, {})).toEqual({
			entry: undefined,
			problems: []
		});
	});
});
