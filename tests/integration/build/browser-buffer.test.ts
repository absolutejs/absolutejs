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

/* A browser `Buffer`, as Next's client bundle provides one: the page's own
 * code and a dependency both name Node's global, and both work in the
 * browser (build/bufferGlobal.ts). Before this they threw "Buffer is not
 * defined" (the Next corpus: @hapi/hoek, Mantine's dependencies). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

/* A package that reaches for the global, as @hapi/hoek does. */
const DEPENDENCY: Record<string, string> = {
	'index.js': `export const encode = (text) => Buffer.from(text).toString('base64');
`,
	'package.json': `{ "name": "encodes-with-buffer", "type": "module", "main": "index.js" }
`
};

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: 'build',
	reactDirectory: 'src/frontend/react'
});
`,
	'package.json': `{ "name": "browser-buffer-app", "private": true, "type": "module" }
`,
	'src/backend/server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { BufferPage } from '../frontend/react/pages/BufferPage';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/buffer', () =>
		handleReactPageRequest({
			index: asset(manifest, 'BufferPageIndex'),
			Page: BufferPage,
			props: {}
		})
	)
	.use(networking);
`,
	'src/frontend/react/pages/BufferPage.tsx': `import { useEffect, useState } from 'react';
import { encode } from 'encodes-with-buffer';

export const BufferPage = () => {
	const [own, setOwn] = useState('');
	const [dependency, setDependency] = useState('');
	useEffect(() => {
		setOwn(Buffer.from('own').toString('hex'));
		setDependency(encode('dependency'));
	}, []);

	return (
		<html>
			<head>
				<meta charSet="utf-8" />
				<title>Buffer</title>
			</head>
			<body>
				<p id="own">{own}</p>
				<p id="dependency">{dependency}</p>
			</body>
		</html>
	);
};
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

type Command = 'dev' | 'start';

const COMMAND_ARGS: Record<Command, string[]> = {
	dev: ['dev', 'src/backend/server.ts'],
	start: ['start', 'src/backend/server.ts', '--outdir', 'start-build']
};

const startApp = async (command: Command) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-browser-buffer-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	await mkdir(join(root, 'node_modules', 'encodes-with-buffer'), {
		recursive: true
	});
	await Promise.all(
		Object.entries(DEPENDENCY).map(([name, contents]) =>
			writeFile(
				join(root, 'node_modules', 'encodes-with-buffer', name),
				contents
			)
		)
	);
	const port = await getAvailablePort();
	const proc = Bun.spawn(['bun', CLI_ENTRY, ...COMMAND_ARGS[command]], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: command === 'start' ? 'production' : 'development',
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
			const response = await fetch(`${baseUrl}/buffer`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${command} did not serve /buffer`);
};

describe.each(['start', 'dev'] as const)(
	'Buffer in the browser, absolute %s',
	(command) => {
		let app: Awaited<ReturnType<typeof startApp>> | undefined;

		beforeAll(async () => {
			await ensureDistBuild();
			app = await startApp(command);
		}, 600_000);

		afterAll(async () => {
			await app?.stop();
		}, 60_000);

		test("works in the page's own code and in a dependency", async () => {
			if (!app) throw new Error('app is not running');
			const pageErrors: string[] = [];
			const shim: number[] = [];
			const session = await openPage(`${app.baseUrl}/buffer`, {
				waitUntil: 'load',
				onPage: (page) => {
					page.on('pageerror', (error) =>
						pageErrors.push(error.message)
					);
					page.on('response', (response) => {
						if (
							new URL(response.url()).pathname ===
							'/absolute/buffer.js'
						)
							shim.push(response.status());
					});
				}
			});
			try {
				const { page } = session;
				await page.waitForFunction(
					() =>
						document.querySelector('#dependency')?.textContent !==
						'',
					undefined,
					{ timeout: 30_000 }
				);
				expect(await page.locator('#own').textContent()).toBe(
					Buffer.from('own').toString('hex')
				);
				expect(await page.locator('#dependency').textContent()).toBe(
					Buffer.from('dependency').toString('base64')
				);
				expect(pageErrors).toEqual([]);
				// Fetched once, however many outputs import it.
				expect(shim).toEqual([200]);
			} finally {
				await session.close();
			}
		}, 60_000);
	}
);
