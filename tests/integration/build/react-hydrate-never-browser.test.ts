import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { build } from '../../../src/core/build';
import { handleReactPageRequest } from '../../../src/react/pageHandler';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { unservedPath } from '../../helpers/unservedPath';

/* `<Hydrate never>` on a React page.
 *
 * The region holds an async component — something only the server can
 * render. The page around it hydrates and keeps its state; the region's
 * markup is left exactly as the server sent it, with no hydration error.
 * After the server's data changes, `invalidate()` gives the mounted page
 * new props: the region shows the new server rendering, and the counter
 * outside it still has its clicks. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const fixtureRoot = join(
	repoRoot,
	'.test-builds',
	`react-hydrate-never-${process.pid}`
);
const fromSource = (path: string) =>
	resolve(repoRoot, 'src', path).replace(/\\/g, '/');

const PAGE = `import { useEffect, useState } from 'react';
import { Hydrate } from '@absolutejs/absolute/react/components';
import { invalidate } from '${fromSource('client/invalidate')}';

type Props = { version: number };

const Report = async ({ version }: Props) => {
	await new Promise((done) => setTimeout(done, 5));

	return <p id="report">report v{version} from the region-only component</p>;
};

export function HydratePage({ version }: Props) {
	const [clicks, setClicks] = useState(0);
	useEffect(() => {
		Reflect.set(window, '__pageHydrated', true);
	}, []);

	return (
		<html lang="en">
			<head>
				<title>Hydrate never</title>
			</head>
			<body>
				<button id="clicks" type="button" onClick={() => setClicks(clicks + 1)}>
					clicks {clicks}
				</button>
				<p id="outside">outside v{version}</p>
				<button
					id="refresh"
					type="button"
					onClick={async () => {
						Reflect.set(window, '__outcome', await invalidate());
					}}
				>
					refresh
				</button>
				<Hydrate never>
					<Report version={version} />
				</Hydrate>
			</body>
		</html>
	);
}
`;

type ServedApp = {
	baseUrl: string;
	state: { version: number };
	stop: () => void;
};

let app: ServedApp | undefined;

const isReactPage = (
	value: unknown
): value is Parameters<typeof handleReactPageRequest>[0]['Page'] =>
	typeof value === 'function';

beforeAll(async () => {
	await ensureDistBuild();
	await mkdir(join(fixtureRoot, 'react', 'pages'), { recursive: true });
	await writeFile(
		join(fixtureRoot, 'react', 'pages', 'HydratePage.tsx'),
		PAGE
	);
	const rel = (path: string) =>
		relative(process.cwd(), join(fixtureRoot, path));
	const result = await build({
		buildDirectory: rel('build'),
		mode: 'production',
		options: { throwOnError: true },
		reactDirectory: rel('react')
	});
	const pageModule: unknown = await import(
		join(fixtureRoot, 'react', 'pages', 'HydratePage.tsx')
	);
	const Page: unknown =
		typeof pageModule === 'object' && pageModule !== null
			? Reflect.get(pageModule, 'HydratePage')
			: undefined;
	if (!isReactPage(Page)) throw new Error('fixture page did not load');
	const buildDir = join(fixtureRoot, 'build');
	const manifest = result?.manifest ?? {};
	const state: ServedApp['state'] = { version: 1 };
	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === '/page')
				return handleReactPageRequest({
					index: manifest.HydratePageIndex ?? '',
					Page,
					props: { version: state.version },
					request
				});
			if (extname(pathname) === '') return unservedPath(pathname);
			const filePath = join(buildDir, pathname);
			if (!existsSync(filePath))
				return new Response(null, { status: 404 });

			return new Response(Bun.file(filePath), {
				headers: {
					'Content-Type': filePath.endsWith('.js')
						? 'text/javascript; charset=utf-8'
						: 'application/octet-stream'
				}
			});
		}
	});
	app = {
		baseUrl: `http://localhost:${server.port}`,
		state,
		stop: () => server.stop(true)
	};
}, 300_000);

afterAll(async () => {
	app?.stop();
	await rm(fixtureRoot, { force: true, recursive: true });
});

describe('<Hydrate never> on a React page', () => {
	test('the server renders the region and the browser leaves it alone', async () => {
		if (!app) throw new Error('fixture app is not running');
		app.state.version = 1;
		const html = await (await fetch(`${app.baseUrl}/page`)).text();
		expect(html).toContain('report v');
		expect(html).toContain('data-absolute-region="never"');

		const errors: string[] = [];
		const messages: string[] = [];
		const scripts: string[] = [];
		const session = await openPage(`${app.baseUrl}/page`, {
			consoleLog: (message) => messages.push(message),
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
				page.on('response', async (response) => {
					if (response.request().resourceType() !== 'script') return;
					scripts.push(await response.text().catch(() => ''));
				});
			}
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() => Reflect.get(window, '__pageHydrated') === true,
				undefined,
				{ timeout: 30_000 }
			);
			await page.click('#clicks');
			await page.click('#clicks');
			await page.waitForFunction(
				() =>
					document.querySelector('#clicks')?.textContent ===
					'clicks 2'
			);
			expect(await page.textContent('#report')).toBe(
				'report v1 from the region-only component'
			);

			// The server's data changes; the page is refreshed in place.
			await page.evaluate(() =>
				Reflect.set(window, '__sameDocument', true)
			);
			app.state.version = 2;
			await page.click('#refresh');
			await page.waitForFunction(
				() => Reflect.get(window, '__outcome') !== undefined,
				undefined,
				{ timeout: 10_000 }
			);
			expect(
				await page.evaluate(() => Reflect.get(window, '__outcome'))
			).toBe('updated');
			expect(await page.textContent('#report')).toBe(
				'report v2 from the region-only component'
			);
			expect(await page.textContent('#outside')).toBe('outside v2');
			expect(await page.textContent('#clicks')).toBe('clicks 2');
			expect(
				await page.evaluate(() => Reflect.get(window, '__sameDocument'))
			).toBe(true);
			expect(errors).toEqual([]);
			// The region's component is not in the browser's code at all.
			expect(scripts.length).toBeGreaterThan(0);
			expect(
				scripts.filter((script) =>
					script.includes('from the region-only component')
				)
			).toEqual([]);
			expect(
				messages.filter((message) =>
					/hydrat|recoverable|Minified React error/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 120_000);
});
