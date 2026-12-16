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
import { dirname, join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { getAvailablePort } from '../../helpers/ports';

/* A converted Pages Router app's `_document` renders on the server only, as
 * in Next: its `<html>`, `<head>` and `<body>` are in the page, the page
 * hydrates inside `<div id="__next">`, and neither the Document nor what it
 * imports reaches the browser (the Next corpus: with-mantine shipped
 * @mantine/next's server renderer, 161 KB against Next's 111 KB). The files
 * are the converter's output (migrate/next/pagesRouter.ts). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MARKER = 'SERVER_ONLY_DOCUMENT_MARKER';

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: 'build',
	fileRoutes: true,
	reactDirectory: '.'
});
`,
	'package.json': `{ "name": "server-document-app", "private": true, "type": "module" }
`,
	'routes/index.tsx': `import { useState } from 'react';
import { withNextPage } from '@absolutejs/absolute/next/router';
import NextApp from '../shell/_app';

const Home = () => {
	const [count, setCount] = useState(0);

	return (
		<button id="count" onClick={() => setCount(count + 1)} type="button">
			count {count}
		</button>
	);
};

export default withNextPage(Home, '/', NextApp);
`,
	'routes/layout.tsx': `import { nextRootLayout } from '@absolutejs/absolute/next/app';

// Rendered on the server only, as in Next: the browser never loads it.
export default nextRootLayout({ document: () => import('../shell/_document') });
`,
	'shell/_app.tsx': `import type { AppProps } from '@absolutejs/absolute/next/app';

export default function MyApp({ Component, pageProps }: AppProps) {
	return <Component {...pageProps} />;
}
`,
	'shell/_document.tsx': `import Document, { Head, Html, Main, NextScript } from '@absolutejs/absolute/next/document';
import { serverStyles } from './serverStyles';

export default class MyDocument extends Document {
	static getInitialProps = serverStyles;

	render() {
		return (
			<Html lang="en">
				<Head>
					<link href="https://document.example" rel="preconnect" />
				</Head>
				<body className="document-body">
					<Main />
					<NextScript />
				</body>
			</Html>
		);
	}
}
`,
	// What a CSS-in-JS server renderer stands for: only the document needs it.
	'shell/serverStyles.ts': `export const serverStyles = async () => ({ styles: '${MARKER}' });
`,
	'src/backend/server.ts': `import { fileRoutes, networking, prepare } from '@absolutejs/absolute';
import { Elysia } from 'elysia';
import { routeTree } from '../routes.gen';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.use(fileRoutes(routeTree, manifest))
	.use(networking);
`
};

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

/* Processes whose command line names the app folder: the server child
 * `absolute start` spawned. */
const killSurvivors = async (root: string) => {
	const pgrep = Bun.spawn(['pgrep', '-f', root], {
		stderr: 'ignore',
		stdout: 'pipe'
	});
	const output = await new Response(pgrep.stdout).text();
	output
		.split('\n')
		.map(Number)
		.filter(
			(pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid
		)
		.forEach((pid) => {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// already gone
			}
		});
};

const START_ARGS = [
	'start',
	'src/backend/server.ts',
	'--outdir',
	'start-build'
];

const startApp = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-server-document-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	const proc = Bun.spawn(['bun', CLI_ENTRY, ...START_ARGS], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'ignore'
	});
	const baseUrl = `http://localhost:${port}`;
	const stop = async () => {
		proc.kill();
		await proc.exited;
		await killSurvivors(root);
		await rm(root, { force: true, recursive: true });
	};

	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			const response = await fetch(`${baseUrl}/`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error('absolute start did not serve /');
};

let app: Awaited<ReturnType<typeof startApp>> | undefined;

beforeAll(async () => {
	await ensureDistBuild();
	app = await startApp();
}, 600_000);

afterAll(async () => {
	await app?.stop();
}, 60_000);

const baseUrl = () => {
	if (!app) throw new Error('app is not running');

	return app.baseUrl;
};

describe("a converted app's _document", () => {
	test('is the document the server sends', async () => {
		const html = await (await fetch(`${baseUrl()}/`)).text();
		expect(html).toContain('<html lang="en"');
		expect(html).toContain('href="https://document.example"');
		expect(html).toContain('class="document-body"');
		expect(html).toContain('<div id="__next">');
	});

	test('stays out of the browser, and the page hydrates without it', async () => {
		const pageErrors: string[] = [];
		const scripts: Promise<string>[] = [];
		const session = await openPage(`${baseUrl()}/`, {
			waitUntil: 'load',
			onPage: (page) => {
				page.on('pageerror', (error) => pageErrors.push(error.message));
				page.on('console', (message) => {
					if (message.type() === 'error')
						pageErrors.push(message.text());
				});
				page.on('response', (response) => {
					if (response.url().endsWith('.js'))
						scripts.push(response.text());
				});
			}
		});
		try {
			const { page } = session;
			await page.click('#count');
			await page.waitForFunction(
				() =>
					document.querySelector('#count')?.textContent === 'count 1',
				undefined,
				{ timeout: 30_000 }
			);
			const bodies = await Promise.all(scripts);
			expect(bodies.length).toBeGreaterThan(0);
			expect(bodies.filter((body) => body.includes(MARKER))).toEqual([]);
			// The server's document is still there after hydration.
			expect(
				await page.evaluate(() => ({
					body: document.body.className,
					lang: document.documentElement.lang,
					preconnect: document.querySelector(
						'link[href="https://document.example"]'
					)
						? 'kept'
						: 'gone'
				}))
			).toEqual({
				body: 'document-body',
				lang: 'en',
				preconnect: 'kept'
			});
			expect(pageErrors).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});
