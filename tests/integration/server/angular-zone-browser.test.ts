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
import { join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* An app with `angular: { changeDetection: 'zone' }` (zone.js installed).
 * Nothing in these components uses signals: every update is a plain field
 * written from a timer or after an `await`, which only zone.js notices.
 *
 * - The server waits for an `async ngOnInit` that awaits a timer, on the
 *   page and in an Angular island.
 * - In the browser, timers and a click whose update lands in a timer
 *   repaint: on the page, in a `@defer` block, and in an Angular island,
 *   on the Angular page and on a React page.
 * - The server streams the streaming slot's resolution. (Its browser half
 *   is not asserted: an Angular page loses a streamed slot's content in
 *   zoneless mode as well, a separate defect.)
 * - Angular never warns that zone.js is loaded under zoneless change
 *   detection (NG0914).
 * - Dev: an HMR edit to an `async` method keeps zone tracking after its
 *   `await`.
 *
 * Built against dist/, as an app gets the package. Runs `absolute start`,
 * or `absolute dev` with ANGULAR_ZONE_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.ANGULAR_ZONE_MODE === 'dev' ? 'dev' : 'start';
// Apart by more than one: `absolute start` pre-renders on the next port.
const PORT = MODE === 'dev' ? 4724 : 4720;
const PAGE_FILE = 'src/frontend/angular/pages/zone-page.ts';

const PAGE_SOURCE = `import { Component, inject, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Island, StreamSlotComponent } from '@absolutejs/absolute/angular';
import { ZoneDeferred } from '../zone-deferred';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Component({
	imports: [Island, StreamSlotComponent, ZoneDeferred],
	selector: 'zone-page',
	standalone: true,
	template: \`
		<p data-testid="awaited">{{ awaited }}</p>
		<p data-testid="timer">{{ timer }}</p>
		<button data-testid="later" type="button" (click)="later()">{{ laterText }}</button>
		<abs-stream-slot fallbackHtml="<p>slot loading</p>" id="zone-slot" [resolve]="slotResolve"></abs-stream-slot>
		@defer (on idle) {
			<zone-deferred />
		} @placeholder {
			<p>deferred placeholder</p>
		}
		<absolute-island component="ZoneBadge" framework="angular"></absolute-island>
		<a data-testid="to-react" href="/react">react</a>
	\`
})
export class ZonePage {
	private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
	awaited = 'pending';
	timer = 'timer pending';
	count = 0;
	laterText = 'LATER 0';

	readonly slotResolve = async () => {
		await wait(20);

		return '<section data-testid="slot">zone slot resolved</section>';
	};

	async ngOnInit() {
		if (this.browser) {
			void import('@absolutejs/absolute/client/navigation').then(
				({ enableNavigation }) => {
					enableNavigation();
				}
			);
			setTimeout(() => {
				this.timer = 'timer fired';
			}, 50);
		}
		await wait(30);
		this.awaited = 'resolved after await';
	}

	async later() {
		await wait(20);
		this.count += 1;
		this.laterText = 'LATER ' + this.count;
	}
}
`;

const BADGE_SOURCE = `import { Component } from '@angular/core';

@Component({
	selector: 'zone-badge',
	standalone: true,
	template: \`
		<p data-testid="badge-awaited">{{ awaited }}</p>
		<button data-testid="badge" type="button" (click)="bump()">BADGE {{ clicks }}</button>
	\`
})
export class ZoneBadge {
	awaited = 'island pending';
	clicks = 0;

	async ngOnInit() {
		await new Promise((resolve) => setTimeout(resolve, 20));
		this.awaited = 'island resolved';
	}

	bump() {
		setTimeout(() => {
			this.clicks += 1;
		}, 20);
	}
}
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angular: { changeDetection: 'zone' },
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build',
	islands: { registry: './src/islands/registry.ts' },
	reactDirectory: './src/frontend/react'
});
`,
	'package.json': JSON.stringify({
		name: 'angular-zone-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { ReactHost } from './src/frontend/react/pages/ReactHost';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', ({ request }) =>
		handleAngularPageRequest({ collectStreamingSlots: true, indexPath: asset(manifest, 'ZonePageIndex'), pagePath: asset(manifest, 'ZonePage'), request })
	)
	.get('/react', () =>
		handleReactPageRequest({ index: asset(manifest, 'ReactHostIndex'), Page: ReactHost })
	)
	.get('/ready', async () => {
		await Bun.sleep(1);

		return 'ready';
	})
	.use(networking);
`,
	'src/frontend/angular/pages/zone-page.ts': PAGE_SOURCE,
	'src/frontend/angular/zone-deferred.ts': `import { Component } from '@angular/core';

@Component({
	selector: 'zone-deferred',
	standalone: true,
	template: '<p data-testid="deferred">{{ text }}</p>'
})
export class ZoneDeferred {
	text = 'deferred loaded';

	ngOnInit() {
		setTimeout(() => {
			this.text = 'deferred tick';
		}, 30);
	}
}
`,
	'src/frontend/react/pages/ReactHost.tsx': `import { Island } from '@absolutejs/absolute/react';

export const ReactHost = () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>React host</title>
		</head>
		<body>
			<Island component="ZoneBadge" framework="angular" props={{}} />
			<script
				dangerouslySetInnerHTML={{ __html: 'window.__reactHostRan = true;' }}
			/>
		</body>
	</html>
);
`,
	'src/islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { ZoneBadge } from './zone-badge';

export const islandRegistry = defineIslandRegistry({ angular: { ZoneBadge } });
`,
	'src/islands/zone-badge.ts': BADGE_SOURCE,
	'tsconfig.json': JSON.stringify({
		compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' }
	})
};

let root = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
let serverOutput = '';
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

const collect = async (stream: ReadableStream<Uint8Array>) => {
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		const text = decoder.decode(chunk);
		serverOutput += text;
		process.stdout.write(text);
	}
};

const waitForServer = async (attempt = 0): Promise<void> => {
	if (attempt >= 480) throw new Error(`${MODE} server did not start`);
	const up = await fetch(url('/ready'))
		.then(async (response) => {
			const body = await response.text();

			return response.ok && body === 'ready';
		})
		.catch(() => false);
	if (up) return;
	await Bun.sleep(250);
	await waitForServer(attempt + 1);
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-zone-'));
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
		stderr: 'pipe',
		stdout: 'pipe'
	});
	if (server.stdout instanceof ReadableStream) void collect(server.stdout);
	if (server.stderr instanceof ReadableStream) void collect(server.stderr);
	await waitForServer();
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const textOf = (testId: string) =>
	`document.querySelector('[data-testid="${testId}"]')?.textContent?.trim()`;

const waitForText = async (
	page: import('playwright').Page,
	testId: string,
	expected: string,
	messages: string[]
) =>
	page
		.waitForFunction(
			`${textOf(testId)} === ${JSON.stringify(expected)}`,
			undefined,
			{
				timeout: 15_000
			}
		)
		.catch(async () => {
			const actual: unknown = await page.evaluate(textOf(testId));
			throw new Error(
				`${testId} read ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}. Browser messages:\n${messages.join('\n')}`
			);
		});

const islandHydrated = (page: import('playwright').Page) =>
	page.waitForFunction(
		() =>
			document.querySelector(
				'[data-component="ZoneBadge"][data-island="true"][data-hydrated="true"]'
			) !== null,
		undefined,
		{ timeout: 15_000 }
	);

const ZONE_WARNING = /NG0914/;

describe(`Angular zone mode (${MODE})`, () => {
	test('the server waits for async work on the page and in the island', async () => {
		const html = await (await fetch(url('/'))).text();
		const island = html.slice(html.indexOf('data-component="ZoneBadge"'));

		expect(html).toContain('resolved after await');
		expect(html).toContain('zone slot resolved');
		expect(island).toContain('island resolved');
	});

	test('zone change detection repaints the page, the @defer block and the island', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await islandHydrated(page);
			await waitForText(page, 'timer', 'timer fired', messages);
			await waitForText(page, 'deferred', 'deferred tick', messages);
			await page.getByTestId('later').click();
			await waitForText(page, 'later', 'LATER 1', messages);
			await page.getByTestId('badge').click();
			await waitForText(page, 'badge', 'BADGE 1', messages);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|error|NG0/i.test(message)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('an Angular island on a React page runs in zone mode too', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/react'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await islandHydrated(page);
			await page.getByTestId('badge').click();
			await waitForText(page, 'badge', 'BADGE 1', messages);
			expect(
				messages.filter((message) => /error|NG0/i.test(message))
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('a soft navigation away from a zone-mode page runs the next page', async () => {
		const messages: string[] = [];
		const session = await openPage(url('/'), {
			consoleLog: (message) => messages.push(message)
		});
		try {
			const { page } = session;
			page.on('pageerror', (error) =>
				messages.push(`pageerror: ${error.message}`)
			);
			await islandHydrated(page);
			await page.evaluate(() => {
				Reflect.set(document, '__documentMark', true);
			});
			/* zone.js makes the global Promise ZoneAwarePromise, and the
			 * View Transition's promises are native: the navigation layer
			 * once missed them, ran the React page's scripts before the swap
			 * into the parsed document, and nothing ever hydrated. */
			await page.getByTestId('to-react').click();
			await page.waitForFunction(
				() => document.title === 'React host',
				undefined,
				{ timeout: 15_000 }
			);
			await islandHydrated(page);
			await page.getByTestId('badge').click();
			await waitForText(page, 'badge', 'BADGE 1', messages);

			// The page's own inline script ran (the island alone would not
			// show it: the islands runtime already on the page hydrates it).
			await page.waitForFunction(
				() => Reflect.get(window, '__reactHostRan') === true,
				undefined,
				{ timeout: 15_000 }
			);

			expect(
				await page.evaluate(
					() => Reflect.get(document, '__documentMark') === true
				)
			).toBe(true);
		} finally {
			await session.close();
		}
	}, 60_000);

	test('Angular never warns about zone.js under zoneless change detection', () => {
		expect(serverOutput).not.toMatch(ZONE_WARNING);
	});

	test.skipIf(MODE !== 'dev')(
		'an HMR edit to an async method keeps zone tracking after its await',
		async () => {
			const messages: string[] = [];
			const session = await openPage(url('/'), {
				consoleLog: (message) => messages.push(message)
			});
			try {
				const { page } = session;
				await islandHydrated(page);
				await page.getByTestId('later').click();
				await waitForText(page, 'later', 'LATER 1', messages);

				const path = join(root, PAGE_FILE);
				const source = await readFile(path, 'utf8');
				await writeFile(
					path,
					source.replace('this.count += 1;', 'this.count += 10;')
				);

				/* Click until the edit is live. The update lands after an
				 * `await`, so without zone tracking the text never changes
				 * from a click at all. */
				const deadline = Date.now() + 30_000;
				const read = async () => {
					const value: unknown = await page.evaluate(textOf('later'));

					return typeof value === 'string' ? value : '';
				};
				const clickUntilEdited = async (): Promise<string> => {
					const before = await read();
					await page.getByTestId('later').click();
					await Bun.sleep(400);
					const after = await read();
					const delta =
						Number(after.replace('LATER ', '')) -
						Number(before.replace('LATER ', ''));
					if (delta === 10) return after;
					if (Date.now() > deadline)
						throw new Error(
							`The edited method never repainted (last ${before} → ${after}). Browser messages:\n${messages.join('\n')}`
						);
					await Bun.sleep(600);

					return clickUntilEdited();
				};
				await clickUntilEdited();
				expect(
					messages.filter((message) => ZONE_WARNING.test(message))
				).toEqual([]);
			} finally {
				await session.close();
			}
		},
		60_000
	);
});
