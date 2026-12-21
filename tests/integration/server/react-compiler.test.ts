import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* `react: { compiler: true }`: React Compiler runs over the project's own
 * React files in the browser bundles, the page's and the islands', and in
 * the dev module server. What it buys is visible in a browser: a parent
 * that re-renders leaves a child with unchanged props alone, because the
 * compiler memoized the child's element. A component opting out with
 * 'use no memo' is the control, its child re-rendering on every click.
 *
 * Built against dist/, as an app gets the package. Runs `absolute start`,
 * or `absolute dev` with REACT_COMPILER_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.REACT_COMPILER_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4732 : 4730;

const parentSource = (
	name: string,
	directive: string
) => `import { useState } from 'react';
import { recordRender } from './renders';

const Child = ({ id, label }: { id: string; label: string }) => {
	recordRender(id);

	return <p data-testid={id}>{label}</p>;
};

export const ${name} = ({ id }: { id: string }) => {
	${directive}
	const [clicks, setClicks] = useState(0);

	return (
		<div>
			<button data-testid={id + '-button'} onClick={() => setClicks(clicks + 1)} type="button">
				{id} {clicks}
			</button>
			<Child id={id + '-child'} label="unchanged" />
		</div>
	);
};
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	islands: { registry: './src/islands/registry.ts' },
	react: { compiler: true },
	reactDirectory: './src/frontend/react'
});
`,
	'package.json': JSON.stringify({
		name: 'react-compiler-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { CompilerPage } from './src/frontend/react/pages/CompilerPage';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({ index: asset(manifest, 'CompilerPageIndex'), Page: CompilerPage })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/react/components/Memoized.tsx': parentSource('Memoized', ''),
	'src/frontend/react/components/NotMemoized.tsx': parentSource(
		'NotMemoized',
		"'use no memo';"
	),
	'src/frontend/react/components/renders.ts': `/* Counts renders per id, in the browser only. A .ts file, so the
 * compiler leaves it alone. */
export const recordRender = (id: string) => {
	if (typeof window === 'undefined') return;
	const target = window as unknown as { __renders?: Record<string, number> };
	target.__renders ??= {};
	target.__renders[id] = (target.__renders[id] ?? 0) + 1;
};
`,
	'src/frontend/react/pages/CompilerPage.tsx': `import { Island } from '@absolutejs/absolute/react';
import { Memoized } from '../components/Memoized';
import { NotMemoized } from '../components/NotMemoized';

export const CompilerPage = () => (
	<html>
		<head>
			<meta charSet="utf-8" />
			<title>compiler</title>
		</head>
		<body>
			<Memoized id="page" />
			<NotMemoized id="control" />
			<Island component="IslandParent" framework="react" props={{ id: 'island' }} />
		</body>
	</html>
);
`,
	'src/islands/IslandParent.tsx': parentSource('IslandParent', '').replace(
		"from './renders'",
		"from '../frontend/react/components/renders'"
	),
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { IslandParent } from './IslandParent';

export const islandRegistry = defineIslandRegistry({ react: { IslandParent } });
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: { jsx: 'react-jsx' }
	})
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const url = (path: string) => `http://localhost:${PORT}${path}`;

/* Every package from the repo's node_modules, with @absolutejs/absolute as
 * this checkout (its dist/). */
const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter((name) => name !== '@absolutejs' && name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(repoRoot, join(target, '@absolutejs', 'absolute'))
	]);
};

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error(`${MODE} server did not start`);
	const up = await fetch(url('/ready'))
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
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-react-compiler-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	server = Bun.spawn(['bun', CLI_ENTRY, MODE, 'server.ts'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: MODE === 'dev' ? 'development' : 'production',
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

const CLICKS = 3;

describe(`React Compiler (${MODE})`, () => {
	test('a compiled parent re-renders without re-rendering an unchanged child', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			page.on('requestfailed', (request) =>
				messages.push(`requestfailed: ${request.url()}`)
			);
			page.on('response', (response) => {
				if (response.status() >= 400)
					messages.push(`${response.status()}: ${response.url()}`);
			});
			await page
				.waitForFunction(
					() =>
						document.querySelector(
							'[data-component="IslandParent"][data-hydrated="true"]'
						) !== null,
					undefined,
					{ timeout: 15_000 }
				)
				.catch(async () => {
					const island = await page.evaluate(
						() =>
							document.querySelector(
								'[data-component="IslandParent"]'
							)?.outerHTML ?? 'no island element'
					);
					throw new Error(
						`The island never hydrated. Browser messages:\n${messages.join('\n')}\nIsland: ${island}`
					);
				});
			for (const id of ['page', 'control', 'island']) {
				for (let click = 0; click < CLICKS; click++) {
					// eslint-disable-next-line no-await-in-loop
					await page.getByTestId(`${id}-button`).click();
				}
				// eslint-disable-next-line no-await-in-loop
				await page.waitForFunction(
					([target, count]) =>
						document.querySelector(
							`[data-testid="${target}-button"]`
						)?.textContent === `${target} ${count}`,
					[id, CLICKS] as const
				);
			}
			const renders = await page.evaluate(
				() =>
					(
						window as unknown as {
							__renders?: Record<string, number>;
						}
					).__renders ?? {}
			);

			// Hydration renders each child once; the clicks re-render only
			// the parent that opted out of the compiler.
			expect(renders).toEqual({
				'control-child': 1 + CLICKS,
				'island-child': 1,
				'page-child': 1
			});
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|compiler/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});
