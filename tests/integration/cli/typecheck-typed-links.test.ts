import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* Typed links from the app's own Elysia type: the server entry exports its
 * app, `absolute typecheck` registers it in the generated route map
 * (AbsoluteRegister), and `route()` and `<Link href>` are checked against
 * every GET route the app registers, with plugin prefixes and groups
 * applied, plus the project's file routes. Nothing is written by hand.
 *
 * Driven through the command over a fixture, like
 * typecheck-route-map.test.ts, because a type error is a compile failure,
 * not a value, and because the chain (find the app, write the
 * declaration, merge it, read it in the types) is the thing under test. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(repoRoot, 'src', 'cli', 'index.ts');
let projectRoot = '';

const SERVER = `import { Elysia, t } from 'elysia';

const auth = new Elysia({ prefix: '/auth' })
	.get('/signin', () => 'sign in')
	.post('/signout', () => 'signed out');

export const server = new Elysia()
	.use(auth)
	.get('/', () => 'home')
	.group('/admin', (admin) => admin.get('/users', () => 'users'))
	.get(
		'/search',
		{ query: t.Object({ page: t.Optional(t.Number()), q: t.String() }) },
		({ query }) => query.q
	);
`;

const writePage = (body: string) =>
	writeFile(
		join(projectRoot, 'src', 'links.tsx'),
		`import { route } from '@absolutejs/absolute';
import { Link } from '@absolutejs/absolute/react/components';

${body}
`
	);

const typecheck = async () => {
	const proc = Bun.spawn(['bun', CLI_PATH, 'typecheck'], {
		cwd: projectRoot,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);

	return { exitCode, output: `${stdout}\n${stderr}` };
};

beforeAll(async () => {
	await ensureDistBuild();
	projectRoot = await mkdtemp(join(tmpdir(), 'absolute-typed-links-'));
	await mkdir(join(projectRoot, 'src', 'react', 'routes', 'blog'), {
		recursive: true
	});
	await mkdir(join(projectRoot, 'src', 'backend'), { recursive: true });
	await symlink(
		join(repoRoot, 'node_modules'),
		join(projectRoot, 'node_modules')
	);
	await writeFile(
		join(projectRoot, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: { jsx: 'react-jsx', rootDir: '/' },
			exclude: [],
			extends: join(repoRoot, 'tsconfig.json'),
			files: [],
			include: ['src', join(repoRoot, 'types', '**', '*.d.ts')]
		})
	);
	await writeFile(
		join(projectRoot, 'package.json'),
		JSON.stringify({
			scripts: { dev: 'absolute dev src/backend/server.ts' }
		})
	);
	await writeFile(
		join(projectRoot, 'absolute.config.ts'),
		"export default { angularDirectory: 'src/angular', fileRoutes: true, reactDirectory: 'src/react', svelteDirectory: 'src/svelte', vueDirectory: 'src/vue' };\n"
	);
	await Promise.all(
		['angular', 'svelte', 'vue'].map((framework) =>
			mkdir(join(projectRoot, 'src', framework, 'pages'), {
				recursive: true
			})
		)
	);
	await writeFile(join(projectRoot, 'src', 'backend', 'server.ts'), SERVER);
	await writeFile(
		join(projectRoot, 'src', 'react', 'routes', 'blog', '[slug].tsx'),
		'export default function Post() {\n\treturn null;\n}\n'
	);
});

afterAll(async () => {
	if (projectRoot) await rm(projectRoot, { force: true, recursive: true });
});

describe('absolute typecheck: links typed from the registered app', () => {
	test('the server entry’s app is registered in the generated declaration', async () => {
		await writePage('export const nothing = null;');
		await typecheck();
		const declaration = await readFile(
			join(projectRoot, '.absolutejs', 'types', 'routes.d.ts'),
			'utf-8'
		);

		expect(declaration).toContain(
			'import type { server as RegisteredApp } from "../../src/backend/server";'
		);
	}, 180_000);

	test('app routes, plugin and group prefixes, file routes and query schemas pass', async () => {
		await writePage(`export const links = [
	route('/'),
	route('/auth/signin'),
	route('/admin/users'),
	route('/blog/:slug', { slug: 'hello' }),
	route('/search', { query: { page: 2, q: 'shoes' } })
];

export const Nav = () => (
	<nav>
		<Link href="/auth/signin">Sign in</Link>
		<Link href="/blog/hello?ref=nav#top">Post</Link>
		<Link href={route('/admin/users')}>Users</Link>
		<Link href="https://example.com">Elsewhere</Link>
		<Link href="#main">Skip</Link>
	</nav>
);`);
		const { exitCode, output } = await typecheck();

		expect(output).not.toContain('TS2');
		expect(exitCode).toBe(0);
	}, 180_000);

	test('a Link to a path no route serves is an error', async () => {
		await writePage(
			'export const Nav = () => <Link href="/admin/user">Users</Link>;'
		);
		const { exitCode, output } = await typecheck();

		expect(output).toContain('"/admin/user"');
		expect(exitCode).not.toBe(0);
	}, 180_000);

	test('a route that only takes POST is not a link target', async () => {
		await writePage("export const link = route('/auth/signout');");
		const { exitCode, output } = await typecheck();

		expect(output).toContain('"/auth/signout"');
		expect(exitCode).not.toBe(0);
	}, 180_000);

	test('search params are checked against the route’s query schema', async () => {
		await writePage(
			"export const link = route('/search', { query: { q: 7 } });"
		);
		const { exitCode, output } = await typecheck();

		expect(output).toContain('TS2322');
		expect(exitCode).not.toBe(0);
	}, 180_000);
});

/* The same check in every framework's templates: Vue's and Svelte's
 * `Link` and Angular's `absLink` read the same route map, through their
 * own checkers. */
type FrameworkPage = { file: string; source: (href: string) => string };

const FRAMEWORK_PAGES: Record<'angular' | 'svelte' | 'vue', FrameworkPage> = {
	angular: {
		file: 'src/angular/pages/nav.ts',
		source: (href: string) => `import { Component } from '@angular/core';
import { AbsoluteLinkDirective } from '@absolutejs/absolute/angular/components';

@Component({
	imports: [AbsoluteLinkDirective],
	selector: 'app-nav',
	template: '<a [absLink]="target" href="/">Go</a>'
})
export class NavComponent {
	readonly target = '${href}' as const;
}
`
	},
	svelte: {
		file: 'src/svelte/pages/Nav.svelte',
		source: (href: string) => `<script lang="ts">
	import Link from '@absolutejs/absolute/svelte/router/Link.svelte';
</script>

<Link to="${href}">Go</Link>
`
	},
	vue: {
		file: 'src/vue/pages/Nav.vue',
		source: (href: string) => `<script setup lang="ts">
import { Link } from '@absolutejs/absolute/vue';
</script>

<template>
	<Link href="${href}">Go</Link>
</template>
`
	}
};

const writeFrameworkPages = (href: string) =>
	Promise.all(
		Object.values(FRAMEWORK_PAGES).map(({ file, source }) =>
			writeFile(join(projectRoot, file), source(href))
		)
	);

describe('absolute typecheck: links in Vue, Svelte and Angular templates', () => {
	test('a route of the app passes in every framework', async () => {
		await writePage('export const nothing = null;');
		await writeFrameworkPages('/admin/users');
		const { exitCode, output } = await typecheck();

		expect(output).not.toContain('/admin/users');
		expect(exitCode).toBe(0);
	}, 300_000);

	test('a path no route serves fails in every framework', async () => {
		await writeFrameworkPages('/admin/user');
		const { exitCode, output } = await typecheck();

		expect(exitCode).not.toBe(0);
		Object.values(FRAMEWORK_PAGES).forEach(({ file }) => {
			const name = file.split('/').at(-1) ?? file;
			expect(output).toContain(name);
		});
	}, 300_000);
});
