import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { openPage } from '../../../helpers/browser';
import { ensureDistBuild } from '../../../helpers/ensureDistBuild';
import { getAvailablePort } from '../../../helpers/ports';

/* Editing an Angular island re-mounts it in place, as React, Svelte and Vue
 * islands already were, instead of reloading the page: the other islands
 * keep their state, and the slot content the page gave the island (and an
 * island inside it) survives. A logic-only edit leaves the component's
 * Angular ID unchanged, which must not print NG0912 for the island's own
 * previous version.
 *
 * No React Fast Refresh is involved, so unlike island-hmr-browser.test.ts
 * this runs on stock Bun. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: 'src/frontend/angular',
	buildDirectory: 'build',
	htmlDirectory: 'src/frontend/html',
	islands: { registry: 'src/islands/registry.ts' },
	reactDirectory: 'src/frontend/react'
});
`,
	'package.json': `{ "name": "angular-island-hmr-app", "private": true, "type": "module" }
`,
	'src/backend/server.ts': `import { Elysia } from 'elysia';
import {
	asset,
	handleHTMLPageRequest,
	networking,
	prepare
} from '@absolutejs/absolute';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/html', () => handleHTMLPageRequest(asset(manifest, 'AngularIslands')))
	.use(networking);
`,
	'src/frontend/angular/pages/ng-home.ts': `import { Component } from '@angular/core';

@Component({ selector: 'ng-home', standalone: true, template: '<h1>NG_HOME</h1>' })
export class NgHome {}
`,
	'src/frontend/html/pages/AngularIslands.html': `<!doctype html>
<html>
	<head>
		<meta charset="utf-8" />
		<title>Angular islands</title>
	</head>
	<body>
		<h1>ANGULAR_ISLANDS</h1>
		<absolute-island framework="angular" component="NgCounter">
			<absolute-slot name="note">
				<p data-testid="note">PAGE_NOTE</p>
				<absolute-island framework="react" component="ReactCounter" props='{"start":10}'></absolute-island>
			</absolute-slot>
		</absolute-island>
		<absolute-island framework="react" component="ReactCounter" props='{"start":1}'></absolute-island>
	</body>
</html>
`,
	'src/frontend/react/pages/ReactHome.tsx': `export const ReactHome = () => <h1>REACT_HOME</h1>;
`,
	'src/islands/NgCounter.ts': `import { Component, signal } from '@angular/core';
import { IslandSlotComponent } from '@absolutejs/absolute/angular/components';

@Component({
	imports: [IslandSlotComponent],
	selector: 'ng-counter',
	standalone: true,
	template: \`
		<button class="ng-island" type="button" (click)="bump()">NG_ISLAND {{ count() }}</button>
		<absolute-slot name="note"></absolute-slot>
	\`
})
export class NgCounter {
	count = signal(0);

	bump() {
		this.count.update((value) => value + 1);
	}
}
`,
	'src/islands/ReactCounter.tsx': `import { useState } from 'react';

export const ReactCounter = ({ start }: { start: number }) => {
	const [count, setCount] = useState(start);

	return (
		<button className={start === 10 ? 'nested-island' : 'react-island'} onClick={() => setCount(count + 1)} type="button">
			REACT_ISLAND {count}
		</button>
	);
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { NgCounter } from './NgCounter';
import { ReactCounter } from './ReactCounter';

export const islandRegistry = defineIslandRegistry({
	angular: { NgCounter },
	react: { ReactCounter }
});
`,
	'tsconfig.json': `{
	"compilerOptions": {
		"experimentalDecorators": true,
		"jsx": "react-jsx",
		"module": "esnext",
		"moduleResolution": "bundler",
		"skipLibCheck": true,
		"strict": true,
		"target": "esnext"
	}
}
`
};

/* The repo's node_modules may hold an older published
 * @absolutejs/absolute; link every package from it except that one, which
 * points at this checkout (its dist/). */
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

let root = '';
let baseUrl = '';
let server: ReturnType<typeof Bun.spawn> | undefined;

const waitForServer = async () => {
	for (let attempt = 0; attempt < 480; attempt++) {
		if (server?.exitCode !== null && server?.exitCode !== undefined)
			throw new Error(`absolute dev exited with ${server.exitCode}`);
		try {
			const response = await fetch(`${baseUrl}/html`);
			if (response.ok) return;
		} catch {
			// not listening yet
		}
		await Bun.sleep(250);
	}
	throw new Error('dev server did not start');
};

const editFile = async (path: string, from: string, to: string) => {
	const filePath = join(root, path);
	const source = await readFile(filePath, 'utf-8');
	if (!source.includes(from)) throw new Error(`${from} not in ${path}`);
	await writeFile(filePath, source.replace(from, to));
};

const textOf = (page: Page, selector: string) =>
	page.evaluate(
		(target) => document.querySelector(target)?.textContent?.trim() ?? null,
		selector
	);

const waitForText = (page: Page, selector: string, text: string) =>
	page.waitForFunction(
		([target, expected]) =>
			document.querySelector(target ?? '')?.textContent?.trim() ===
			expected,
		[selector, text],
		{ timeout: 30_000 }
	);

const clickAndExpect = async (page: Page, selector: string, text: string) => {
	await page.click(selector);
	await waitForText(page, selector, text);
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute angular island hmr '));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	baseUrl = `http://localhost:${port}`;
	server = Bun.spawn(['bun', CLI_ENTRY, 'dev'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'development',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'ignore'
	});
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

describe('dev: HMR of an Angular island', () => {
	test('an edit re-mounts the island in place and keeps the rest of the page', async () => {
		const messages: string[] = [];
		const session = await openPage(`${baseUrl}/html`, {
			consoleLog: (message) => messages.push(message)
		});
		const { page } = session;
		page.on('pageerror', (error) =>
			messages.push(`pageerror: ${error.message}`)
		);
		try {
			for (const component of ['NgCounter', 'ReactCounter']) {
				await page.waitForSelector(
					`[data-island="true"][data-component="${component}"][data-hydrated="true"]`,
					{ timeout: 30_000 }
				);
			}
			await page.evaluate(() => Reflect.set(window, '__noReload', true));
			await clickAndExpect(page, '.react-island', 'REACT_ISLAND 2');
			await clickAndExpect(page, '.nested-island', 'REACT_ISLAND 11');
			await clickAndExpect(page, '.ng-island', 'NG_ISLAND 1');

			// A template edit.
			await editFile(
				'src/islands/NgCounter.ts',
				'>NG_ISLAND {{',
				'>NG_EDITED {{'
			);
			await waitForText(page, '.ng-island', 'NG_EDITED 0');
			// A logic-only edit: the template, and so the Angular ID, stay.
			await editFile(
				'src/islands/NgCounter.ts',
				'value + 1',
				'value + 2'
			);
			await page.waitForTimeout(500);
			await page.waitForFunction(
				() => {
					const button =
						document.querySelector<HTMLButtonElement>('.ng-island');
					if (!button) return false;
					button.click();
					const value = Number(
						button.textContent?.trim().split(' ').pop()
					);

					return value > 0 && value % 2 === 0;
				},
				undefined,
				{ polling: 500, timeout: 30_000 }
			);

			expect(
				await page.evaluate(() => Reflect.get(window, '__noReload'))
			).toBe(true);
			// The other island and the slot content, nested island included,
			// kept their state.
			expect(await textOf(page, '.react-island')).toBe('REACT_ISLAND 2');
			expect(await textOf(page, '.nested-island')).toBe(
				'REACT_ISLAND 11'
			);
			expect(await textOf(page, '[data-testid="note"]')).toBe(
				'PAGE_NOTE'
			);
			expect(
				await page.evaluate(
					() =>
						document
							.querySelector('[data-testid="note"]')
							?.closest('absolute-slot')
							?.closest('[data-component="NgCounter"]') !== null
				)
			).toBe(true);
			await clickAndExpect(page, '.nested-island', 'REACT_ISLAND 12');
			expect(
				messages.filter((message) =>
					/NG0|hydrat|pageerror|Failed to update/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 180_000);
});
