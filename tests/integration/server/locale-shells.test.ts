import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/* One stored copy of a page per locale, under the `negotiate` strategy
 * (core/prerenderLocaleCopies.ts), on `absolute start`.
 *
 * One address answers in every locale, so the build stores each other
 * locale's copy beside the page and the server sends the copy the i18n
 * plugin would pick for the visitor: a cookie first, then
 * Accept-Language. A render counter separates "served from disk" from
 * "rendered for the request". */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const fromSource = (path: string) =>
	join(repoRoot, 'src', path).replace(/\\/g, '/');
const PORT = 4657;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '${fromSource('index.ts')}';
import { routing } from './routing';

export default defineConfig({
	buildDirectory: './build',
	htmlDirectory: './html',
	i18n: routing,
	static: { locales: true, routes: ['/page'] }
});
`,
	'html/pages/Placeholder.html':
		'<!doctype html><html><head><title>p</title></head><body>p</body></html>\n',
	'package.json': JSON.stringify({
		name: 'locale-shells-fixture',
		type: 'module'
	}),
	'routing.ts': `import { defineI18nRouting } from '${fromSource('index.ts')}';

export const routing = defineI18nRouting({
	defaultLocale: 'en',
	locales: ['en', 'fr'],
	strategy: 'negotiate'
});
`,
	'server.ts': `import { Elysia } from 'elysia';
import { defineI18n, i18nPlugin, networking, prepare } from '${fromSource('index.ts')}';
import { routing } from './routing';

const { absolutejs } = await prepare();
const renders = { page: 0 };
const i18n = defineI18n({
	...routing,
	loaders: { fr: { hello: 'Bonjour' } },
	messages: { hello: 'Hello' }
});

export const server = new Elysia()
	.use(absolutejs)
	.use(i18nPlugin(i18n))
	.get('/page', ({ i18n: request }) => {
		renders.page += 1;

		return new Response(
			'<!doctype html><html><body><main>' + request.t('hello') + '</main></body></html>',
			{ headers: { 'content-type': 'text/html; charset=utf-8' } }
		);
	})
	.get('/renders', () => renders)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'tsconfig.json': JSON.stringify({ compilerOptions: {} })
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(target, { recursive: true });
	const entries = await readdir(source);
	await Promise.all(
		entries
			.filter((name) => name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name)))
	);
};

const url = (path: string) => `http://localhost:${PORT}${path}`;

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error('production server did not start');
	if (server && server.exitCode !== null)
		throw new Error('production server exited');
	const up = await fetch(url('/ready'), {
		signal: AbortSignal.timeout(5_000)
	})
		.then(async (response) => {
			await response.body?.cancel();

			return response.ok;
		})
		.catch(() => false);
	if (up) return;
	await Bun.sleep(250);
	await waitForServer(attempt + 1);
};

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolute-locale-shells-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);

	server = Bun.spawn(['bun', CLI_ENTRY, 'start', 'server.ts'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			PORT: String(PORT),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'inherit'
	});
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const stored = (name: string) => join(root, 'build', '_prerendered', name);
const ask = (path: string, headers: Record<string, string> = {}) =>
	fetch(url(path), { headers, redirect: 'manual' });
const renders = async () =>
	((await (await ask('/renders')).json()) as { page: number }).page;

describe('one stored copy per locale, under negotiate', () => {
	test('the build stores the page and each other locale’s copy', async () => {
		expect(await readFile(stored('page.html'), 'utf-8')).toContain(
			'<main>Hello</main>'
		);
		expect(
			await readFile(stored('_locale/fr/page.html'), 'utf-8')
		).toContain('<main>Bonjour</main>');
		expect(existsSync(stored('_locale/en/page.html'))).toBe(false);
	});

	test('each visitor is sent their locale’s copy, from disk', async () => {
		const before = await renders();
		const anonymous = await ask('/page');
		const french = await ask('/page', {
			'accept-language': 'fr-CA,fr;q=0.9'
		});
		const chose = await ask('/page', { cookie: 'locale=fr' });
		// The cookie is a choice the visitor made; it beats the header.
		const choseEnglish = await ask('/page', {
			'accept-language': 'fr',
			cookie: 'locale=en'
		});

		expect(await anonymous.text()).toContain('<main>Hello</main>');
		expect(await french.text()).toContain('<main>Bonjour</main>');
		expect(await chose.text()).toContain('<main>Bonjour</main>');
		expect(await choseEnglish.text()).toContain('<main>Hello</main>');
		expect(french.headers.get('vary')).toContain('Accept-Language');
		expect(french.headers.get('vary')).toContain('Cookie');
		expect(await renders()).toBe(before);
	});

	test('a copy is not served by its own address', async () => {
		const response = await ask('/_locale/fr/page');

		expect(response.status).toBe(404);
	});

	test('a visitor cannot ask for a copy by the capture header', async () => {
		const response = await ask('/page', {
			'x-absolute-prerender-locale': 'fr'
		});

		expect(await response.text()).toContain('<main>Hello</main>');
	});
});
