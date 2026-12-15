import { afterAll, describe, expect, test } from 'bun:test';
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

/* Angular islands are compiled by the framework, the way Angular pages
 * are, whatever the project's own setup.
 *
 * The app has no tsconfig at all. One island takes a signal `input()`,
 * the other an `@Input()`; before, the first rendered without its label
 * on the server and failed in the browser (NG0315), and the second could
 * not render (Angular's JIT does not support standard decorators). The
 * signal island also has an input no prop sets until a refresh: it shows
 * its own default first, then the prop. Under `absolute start` (ahead of
 * time) and `absolute dev` (JIT). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build',
	islands: { registry: './islands/registry.ts' },
	reactDirectory: './react'
});
`,
	// Angular islands need the Angular directory configured
	// (build/islandFrameworkDirectories.ts); a page keeps it non-empty.
	'angular/pages/placeholder.ts': `import { Component } from '@angular/core';

@Component({ selector: 'placeholder-page', standalone: true, template: '<p>placeholder</p>' })
export class PlaceholderPage {}
`,
	'islands/DecoratedCount.ts': `import { Component, Input, signal } from '@angular/core';

@Component({
	selector: 'decorated-count',
	standalone: true,
	template: '<button data-count="decorated" type="button" (click)="clicks.set(clicks() + 1)">decorated {{ label }} {{ clicks() }}</button>'
})
export class DecoratedCount {
	@Input() label = '';
	clicks = signal(0);
}
`,
	'islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { DecoratedCount } from './DecoratedCount';
import { SignalCount } from './SignalCount';

export const islandRegistry = defineIslandRegistry({
	angular: { DecoratedCount, SignalCount }
});
`,
	'islands/SignalCount.ts': `import { Component, input, signal } from '@angular/core';

@Component({
	selector: 'signal-count',
	standalone: true,
	template: '<button data-count="signal" type="button" (click)="clicks.set(clicks() + 1)">signal {{ label() }} {{ extra() }} {{ clicks() }}</button>'
})
export class SignalCount {
	label = input.required<string>();
	extra = input('none');
	clicks = signal(0);
}
`,
	'package.json': `{ "name": "angular-island-compile-app", "private": true, "type": "module" }
`,
	'react/pages/Host.tsx': `import { Island } from '@absolutejs/absolute/react';
import { invalidate } from '@absolutejs/absolute/client';

export const Host = ({ version }: { version: number }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Host</title>
		</head>
		<body>
			<main id="page">
				<button id="refresh" onClick={async () => Reflect.set(window, '__outcome', await invalidate())} type="button">refresh</button>
				<Island component="SignalCount" framework="angular" props={version > 1 ? { extra: 'late', label: 'v' + version } : { label: 'v' + version }} />
				<Island component="DecoratedCount" framework="angular" props={{ label: 'v' + version }} />
			</main>
		</body>
	</html>
);
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { Host } from './react/pages/Host';

const { absolutejs, manifest } = await prepare();

let version = 1;

export const server = new Elysia()
	.use(absolutejs)
	.get('/', ({ request }) =>
		handleReactPageRequest({
			index: asset(manifest, 'HostIndex'),
			Page: Host,
			props: { version },
			request
		})
	)
	.post('/version/:value', ({ params }) => {
		version = Number(params.value);

		return { version };
	})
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
 * the CLI spawned. */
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

const startApp = async (command: 'dev' | 'start') => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-angular-island-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	const args =
		command === 'start'
			? ['start', 'server.ts', '--outdir', 'start-build']
			: ['dev', 'server.ts'];
	const proc = Bun.spawn(['bun', CLI_ENTRY, ...args], {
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

	for (let attempt = 0; attempt < 360; attempt += 1) {
		if (proc.exitCode !== null) break;
		try {
			if ((await fetch(`${baseUrl}/`)).ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${command} did not serve /`);
};

const running: { stop: () => Promise<void> }[] = [];

afterAll(async () => {
	await Promise.all(running.map((app) => app.stop()));
});

describe.each(['start', 'dev'] as const)('absolute %s', (command) => {
	test('signal and decorated inputs render, hydrate and take new props', async () => {
		await ensureDistBuild();
		const app = await startApp(command);
		running.push(app);
		const { baseUrl } = app;

		const html = await (await fetch(`${baseUrl}/`)).text();
		expect(html).toContain('signal v1 none 0');
		expect(html).toContain('decorated v1 0');

		const errors: string[] = [];
		const messages: string[] = [];
		const session = await openPage(`${baseUrl}/`, {
			consoleLog: (message) => messages.push(message),
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
			}
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() =>
					document.querySelectorAll(
						'[data-island="true"][data-hydrated="true"]'
					).length >= 2,
				undefined,
				{ timeout: 30_000 }
			);
			await page.click('[data-count="signal"]');
			await page.click('[data-count="decorated"]');
			await page.waitForFunction(
				() =>
					document
						.querySelector('[data-count="signal"]')
						?.textContent?.trim() === 'signal v1 none 1' &&
					document
						.querySelector('[data-count="decorated"]')
						?.textContent?.trim() === 'decorated v1 1',
				undefined,
				{ timeout: 15_000 }
			);

			await fetch(`${baseUrl}/version/2`, { method: 'POST' });
			await page.click('#refresh');
			await page
				.waitForFunction(
					() =>
						document
							.querySelector('[data-count="signal"]')
							?.textContent?.trim() === 'signal v2 late 1' &&
						document
							.querySelector('[data-count="decorated"]')
							?.textContent?.trim() === 'decorated v2 1',
					undefined,
					{ timeout: 15_000 }
				)
				.catch(() => undefined);
			const texts = await page.evaluate(() =>
				['signal', 'decorated'].map(
					(name) =>
						document
							.querySelector(`[data-count="${name}"]`)
							?.textContent?.trim() ?? ''
				)
			);
			expect(texts).toEqual(['signal v2 late 1', 'decorated v2 1']);
			expect(errors).toEqual([]);
			expect(
				messages.filter((message) =>
					/NG0\d+|hydrat|\[islands\]/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 600_000);
});
