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

/* A deferred island on an Angular page (docs/DEFERRED_ISLANDS_PLAN.md).
 * The server `Island` marks the element, the page's lowering writes the
 * signed placeholder around the projected fallback with the request's
 * nonce, and the browser fetches the island from `/__absolute/islands`.
 * Angular client-renders the `Island` container, so the browser `Island`
 * adopts the placeholder, and whatever has arrived in it, instead of
 * writing a second copy.
 *
 * `/card` gives a deferred island `<absolute-slot>` content: it waits in
 * the placeholder, moves with it when the browser `Island` adopts it, and
 * goes into the island's slot once the island arrives.
 *
 * Under secureHeaders()' default policy: the loader has to carry the
 * nonce, and nothing may compile in the browser (no 'unsafe-eval'):
 * neither the package's `Island` nor its `IslandStore`, which the page
 * injects. Built
 * against dist/, as an app gets the package. Runs `absolute start`, or
 * `absolute dev` with ANGULAR_DEFERRED_ISLANDS_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE =
	process.env.ANGULAR_DEFERRED_ISLANDS_MODE === 'dev' ? 'dev' : 'start';
const PORT = MODE === 'dev' ? 4702 : 4700;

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
		name: 'angular-deferred-islands-fixture',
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
		handleAngularPageRequest({ indexPath: asset(manifest, 'NgDeferIndex'), pagePath: asset(manifest, 'NgDefer'), request })
	)
	.get('/card', ({ request }) =>
		handleAngularPageRequest({ indexPath: asset(manifest, 'NgCardIndex'), pagePath: asset(manifest, 'NgCard'), request })
	)
	.get('/ready', () => 'ready')
	.use(networking);
`,
	'src/frontend/angular/pages/ng-card.ts': `import { Component, CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';
import { Island } from '@absolutejs/absolute/angular';

@Component({
	imports: [Island],
	schemas: [CUSTOM_ELEMENTS_SCHEMA],
	selector: 'ng-card',
	standalone: true,
	template: \`
		<absolute-island defer component="Card" framework="react" [props]="{}">
			<p data-testid="card-wait">WAITING</p>
			<absolute-slot name="body"><p data-testid="card-body">SLOT {{ source }}</p></absolute-slot>
		</absolute-island>
	\`
})
export class NgCard {
	source = 'FROM PAGE';
}
`,
	'src/frontend/angular/pages/ng-defer.ts': `import { Component, inject, signal } from '@angular/core';
import { Island, IslandStore } from '@absolutejs/absolute/angular';

@Component({
	imports: [Island],
	selector: 'ng-defer',
	standalone: true,
	template: \`
		<button data-testid="page-counter" type="button" (click)="clicks.set(clicks() + 1)">PAGE {{ clicks() }}</button>
		<absolute-island defer component="Greeting" framework="react" [props]="{ name: 'Ng' }">
			<p data-testid="wait">WAITING</p>
		</absolute-island>
		<p data-testid="after">AFTER</p>
	\`
})
export class NgDefer {
	clicks = signal(0);
	// A provider from the package's main entry: compiled in the browser,
	// it would be refused by the policy as Island once was.
	store = inject(IslandStore);
}
`,
	'src/frontend/react/pages/Placeholder.tsx': `export const Placeholder = () => <p>placeholder</p>;
`,
	'src/islands/Card.tsx': `import { useState } from 'react';
import { IslandSlot } from '@absolutejs/absolute/react';

export const Card = () => {
	const [clicks, setClicks] = useState(0);

	return (
		<section>
			<button data-testid="card" onClick={() => setClicks(clicks + 1)} type="button">{\`CARD \${clicks}\`}</button>
			<IslandSlot name="body" />
		</section>
	);
};
`,
	'src/islands/Greeting.tsx': `import { useState } from 'react';

export const Greeting = ({ name }: { name: string }) => {
	const [clicks, setClicks] = useState(0);

	return <button data-testid="greeting" onClick={() => setClicks(clicks + 1)} type="button">{\`HELLO \${name} \${clicks}\`}</button>;
};
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { Card } from './Card';
import { Greeting } from './Greeting';

export const islandRegistry = defineIslandRegistry({ react: { Card, Greeting } });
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
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-deferred-islands-'));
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

describe(`a deferred island on an Angular page (${MODE})`, () => {
	test('the page holds the fallback, a token and a nonced loader', async () => {
		const html = await (await fetch(url('/'))).text();

		expect(html).not.toContain('<absolute-island');
		expect(html).toContain('WAITING');
		expect(html).not.toContain('HELLO Ng');
		expect(html).toMatch(/data-absolute-defer-token="[^"]+"/);
		expect(html).toMatch(
			/data-framework="react">[\s\S]*WAITING[\s\S]*<script nonce="[^"]+">/
		);
	});

	test('the island arrives and hydrates, once, and Angular hydrates the page', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await page.waitForFunction(
				() =>
					document.querySelector(
						'[data-component="Greeting"][data-island="true"][data-hydrated="true"]'
					) !== null
			);
			expect(await page.getByTestId('wait').count()).toBe(0);
			await page.getByTestId('greeting').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="greeting"]')
						?.textContent === 'HELLO Ng 1'
			);
			await page.getByTestId('page-counter').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="page-counter"]')
						?.textContent === 'PAGE 1'
			);
			// One copy: the browser Island adopted the placeholder.
			expect(
				await page.evaluate(
					() =>
						document.querySelectorAll('[data-testid="greeting"]')
							.length
				)
			).toBe(1);
			expect(await page.getByTestId('greeting').isVisible()).toBe(true);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|NG0|Refused to execute|Content Security Policy/i.test(
						message
					)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('slot content waits in the placeholder, then moves into the island', async () => {
		const html = await (await fetch(url('/card'))).text();
		expect(html).toContain('SLOT FROM PAGE');
		expect(html).toContain('data-absolute-slot-key=');

		const messages: string[] = [];
		const session = await openPage(url('/card'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await page.waitForFunction(
				() =>
					document.querySelector(
						'[data-component="Card"][data-island="true"][data-hydrated="true"]'
					) !== null
			);
			await page.getByTestId('card-wait').waitFor({ state: 'detached' });
			const placed = () =>
				page.evaluate(() => {
					const bodies = document.querySelectorAll(
						'[data-testid="card-body"]'
					);
					const [body] = Array.from(bodies);

					return {
						count: bodies.length,
						inSlot:
							body?.closest(
								'[data-component="Card"][data-island="true"] absolute-slot[name="body"]'
							) !== null,
						text: body?.textContent
					};
				});
			expect(await placed()).toEqual({
				count: 1,
				inSlot: true,
				text: 'SLOT FROM PAGE'
			});
			await page.getByTestId('card').click();
			await page.waitForFunction(
				() =>
					document.querySelector('[data-testid="card"]')
						?.textContent === 'CARD 1'
			);
			expect(await placed()).toEqual({
				count: 1,
				inSlot: true,
				text: 'SLOT FROM PAGE'
			});
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|NG0|Refused to execute|Content Security Policy/i.test(
						message
					)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});
