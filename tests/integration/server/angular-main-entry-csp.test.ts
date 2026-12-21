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

/* The package's Angular components imported from the main entry,
 * `@absolutejs/absolute/angular`, under secureHeaders()' default policy
 * (no 'unsafe-eval'). The browser entry re-exports the precompiled copies
 * `@absolutejs/absolute/angular/components` ships, which the app's linker
 * links: the decorated sources compiled in the browser through
 * `new Function`, so the page never hydrated.
 *
 * An Angular island on the page imports from the main entry too, so the
 * page and the island both load the classes: each must be defined once
 * (a second copy reports NG0912). The page provides the i18n token from
 * the main entry, which the `t` pipe from the precompiled copy injects.
 *
 * Built against dist/, as an app gets the package. Runs `absolute start`,
 * or `absolute dev` with ANGULAR_MAIN_ENTRY_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.ANGULAR_MAIN_ENTRY_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4712 : 4710;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react'
});
`,
	'package.json': JSON.stringify({
		name: 'angular-main-entry-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare, secureHeaders } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(secureHeaders())
	.use(absolutejs)
	.get('/', ({ request }) =>
		handleAngularPageRequest({ indexPath: asset(manifest, 'NgMainIndex'), pagePath: asset(manifest, 'NgMain'), request })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/ng-main.ts': `import { Component, signal } from '@angular/core';
import { ABSOLUTE_I18N, CsrfFieldComponent, Island, TPipe } from '@absolutejs/absolute/angular';

@Component({
	imports: [CsrfFieldComponent, Island, TPipe],
	providers: [
		{
			provide: ABSOLUTE_I18N,
			useValue: { dir: 'ltr', locale: 'en', t: (key: string) => 'T:' + key }
		}
	],
	selector: 'ng-main',
	standalone: true,
	template: \`
		<button data-testid="page-counter" type="button" (click)="clicks.set(clicks() + 1)">PAGE {{ clicks() }}</button>
		<p data-testid="translated">{{ 'greeting' | t }}</p>
		<form><absolute-csrf-field /></form>
		<absolute-island component="NgBadge" framework="angular"></absolute-island>
	\`
})
export class NgMain {
	clicks = signal(0);
}
`,
	'src/frontend/react/pages/Placeholder.tsx': `export const Placeholder = () => <p>placeholder</p>;
`,
	'src/islands/ng-badge.ts': `import { Component, signal } from '@angular/core';
import { CsrfFieldComponent } from '@absolutejs/absolute/angular';

@Component({
	imports: [CsrfFieldComponent],
	selector: 'ng-badge',
	standalone: true,
	template: \`
		<button data-testid="badge" type="button" (click)="clicks.set(clicks() + 1)">BADGE {{ clicks() }}</button>
		<form><absolute-csrf-field /></form>
	\`
})
export class NgBadge {
	clicks = signal(0);
}
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { NgBadge } from './ng-badge';

export const islandRegistry = defineIslandRegistry({ angular: { NgBadge } });
`,
	'tsconfig.json': JSON.stringify({
		compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' }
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
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-main-entry-'));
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
			ABSOLUTE_SECRET: 'angular-main-entry-csp-test-secret-0123456789',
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

describe(`Angular components from the main entry (${MODE})`, () => {
	test('the island renders on the server, its main-entry component included', async () => {
		// An island whose server render fails is still rendered by the
		// browser, so check the server's HTML: the island's own markup and
		// the CSRF field it imports from the main entry.
		const html = await (await fetch(url('/'))).text();
		const island = html.slice(html.indexOf('data-component="NgBadge"'));

		expect(island).toContain('data-testid="badge"');
		expect(island).toContain('name="_csrf"');
	});

	test('the page and its island hydrate under the default CSP', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			// On a timeout, fail with what the browser said, so a CSP refusal
			// reads as one instead of as a bare timeout.
			await page
				.waitForFunction(
					() =>
						document.querySelector(
							'[data-component="NgBadge"][data-island="true"][data-hydrated="true"]'
						) !== null,
					undefined,
					{ timeout: 15_000 }
				)
				.catch(() => {
					throw new Error(
						`The island never hydrated. Browser messages:\n${messages.join('\n')}`
					);
				});
			expect(await page.getByTestId('translated').textContent()).toBe(
				'T:greeting'
			);
			await page.getByTestId('page-counter').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="page-counter"]')
						?.textContent === 'PAGE 1'
			);
			await page.getByTestId('badge').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="badge"]')
						?.textContent === 'BADGE 1'
			);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|NG0|Refused to|Content Security Policy|unsafe-eval/i.test(
						message
					)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});
