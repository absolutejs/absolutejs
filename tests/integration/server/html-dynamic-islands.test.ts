import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { openPage } from '../../helpers/browser';

/* Dynamic islands on an HTML page (core/dynamicIslands.ts), pre-rendered
 * partially under `absolute start`.
 *
 *   /shop    the island's props come from the route's hole, per visitor;
 *            the hole is filled without running the route
 *   /plain   no hole declared: the island renders its own props
 *
 * A render counter separates "filled from the route's hole" from "the
 * page was rendered again". */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const PORT = 4681;

const island = (id: string) =>
	`<absolute-island dynamic id="${id}" framework="react" component="Cart" props='{"owner":"nobody","items":0}'><p>CART_LOADING</p></absolute-island>`;

const page = (heading: string, id: string) => `<!doctype html>
<html lang="en">
	<head><meta charset="utf-8" /><title>${heading}</title></head>
	<body>
		<h1>${heading}</h1>
		${island(id)}
	</body>
</html>
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react',
	static: { routes: ['/shop', '/plain'] }
});
`,
	'package.json': JSON.stringify({
		name: 'html-dynamic-islands-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, defineHoles, handleHTMLPageRequest, networking, prepare } from '@absolutejs/absolute';

const { absolutejs, manifest } = await prepare();
const renders = { page: 0 };
const sessionOf = (request: Request) =>
	request.headers.get('cookie')?.match(/session=(\\w+)/)?.[1];

defineHoles('/shop', {
	cart: ({ request }) => ({ items: 2, owner: sessionOf(request) ?? 'guest' })
});

export const server = new Elysia()
	.use(absolutejs)
	.get('/shop', () => {
		renders.page += 1;

		return handleHTMLPageRequest(asset(manifest, 'ShopPage'));
	})
	.get('/plain', () => handleHTMLPageRequest(asset(manifest, 'PlainPage')))
	.get('/renders', () => renders)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/html/pages/PlainPage.html': page('PLAIN_SHELL', 'plain'),
	'src/frontend/html/pages/ShopPage.html': page('SHOP_SHELL', 'cart'),
	'src/frontend/react/pages/Placeholder.tsx': `export const Placeholder = () => <p>placeholder</p>;
`,
	'src/islands/Cart.tsx': `import { useState } from 'react';

export const Cart = ({ items, owner }: { items: number; owner: string }) => {
	const [count, setCount] = useState(items);

	return (
		<button data-testid="cart" onClick={() => setCount(count + 1)} type="button">
			{\`CART \${owner} \${count}\`}
		</button>
	);
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Cart } from './Cart';

export const islandRegistry = defineIslandRegistry({ react: { Cart } });
`,
	'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } })
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const url = (path: string) => `http://localhost:${PORT}${path}`;

type PackageExport = string | { browser: string; import: string };

const browserAndServer = (name: string) => ({
	browser: `./src/${name}/browser.ts`,
	import: `./src/${name}/index.ts`
});

const SOURCE_EXPORTS: Record<string, PackageExport> = {
	'.': './src/index.ts',
	'./angular': browserAndServer('angular'),
	'./client': './src/client/index.ts',
	'./islands': browserAndServer('islands'),
	'./react': browserAndServer('react'),
	'./svelte': browserAndServer('svelte'),
	'./vue': browserAndServer('vue')
};

/* The package is this checkout's sources, as in island-slots-hosts. */
const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	const pkg = join(target, '@absolutejs', 'absolute');
	await mkdir(pkg, { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter((name) => name !== '.bin' && name !== '@absolutejs')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(join(repoRoot, 'src'), join(pkg, 'src')),
		mkdir(join(pkg, 'dist'), { recursive: true }).then(() =>
			symlink(join(repoRoot, 'src', 'dev'), join(pkg, 'dist', 'dev'))
		),
		symlink(join(repoRoot, 'types'), join(pkg, 'types')),
		writeFile(
			join(pkg, 'package.json'),
			JSON.stringify({
				exports: SOURCE_EXPORTS,
				name: '@absolutejs/absolute',
				type: 'module'
			})
		)
	]);
};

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
	root = await mkdtemp(join(tmpdir(), 'absolute-html-dynamic-islands-'));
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
const ask = (path: string, session?: string) =>
	fetch(url(path), {
		headers: session ? { cookie: `session=${session}` } : {}
	});
const renders = async () =>
	((await (await ask('/renders')).json()) as { page: number }).page;

describe('dynamic islands on an HTML page', () => {
	test('the shell keeps the fallback and records the island', async () => {
		const shell = await readFile(stored('shop.html'), 'utf-8');
		expect(shell).toContain('SHOP_SHELL');
		expect(shell).toContain('CART_LOADING');
		expect(shell).not.toContain('CART nobody');
		const holes = await readFile(stored('shop.holes'), 'utf-8');
		expect(holes.startsWith('cart ')).toBe(true);
		expect(decodeURIComponent(holes)).toContain('"component":"Cart"');
	});

	test("the island renders with the route hole's props, per visitor, without the page", async () => {
		const before = await renders();
		const [ada, guest] = await Promise.all([
			ask('/shop', 'ada'),
			ask('/shop')
		]);
		const [adaHtml, guestHtml] = await Promise.all([
			ada.text(),
			guest.text()
		]);

		expect(adaHtml).toContain('SHOP_SHELL');
		expect(adaHtml).toContain('CART ada 2');
		// Island markup, inside the hole's patch script.
		expect(adaHtml).toMatch(/data-island=\\+"true/);
		expect(guestHtml).toContain('CART guest 2');
		expect(await renders()).toBe(before);
	});

	test('without a hole, the island renders its own props', async () => {
		const html = await (await ask('/plain')).text();

		expect(html).toContain('PLAIN_SHELL');
		expect(html).toContain('CART nobody 0');
	});

	test('the island swapped in hydrates', async () => {
		const session = await openPage(url('/shop'));
		try {
			const { page: browserPage } = session;
			await browserPage.waitForFunction(
				() =>
					document.querySelector(
						'[data-island="true"][data-hydrated="true"]'
					) !== null
			);
			await browserPage.getByTestId('cart').click();
			await browserPage.waitForFunction(
				() =>
					document.querySelector('[data-testid="cart"]')
						?.textContent === 'CART guest 3'
			);
		} finally {
			await session.close();
		}
	}, 60_000);
});
