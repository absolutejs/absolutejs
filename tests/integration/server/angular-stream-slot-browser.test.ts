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

/* An Angular page with a `StreamSlotComponent` whose content arrives after
 * the shell, served with `collectStreamingSlots` (`/`) and without it
 * (`/uncollected`). In the browser the streamed content stays on the page
 * and the page hydrates (a signal-driven button counts clicks); without a
 * collector nothing streams, and the page still hydrates.
 *
 * Built against dist/, as an app gets the package. Runs `absolute start`,
 * or `absolute dev` with ANGULAR_STREAM_SLOT_MODE=dev. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MODE = process.env.ANGULAR_STREAM_SLOT_MODE === 'dev' ? 'dev' : 'start';
// Apart by more than one: `absolute start` pre-renders on the next port.
const PORT = MODE === 'dev' ? 4734 : 4730;

const PAGE_SOURCE = `import { Component, signal } from '@angular/core';
import { StreamSlotComponent } from '@absolutejs/absolute/angular';

@Component({
	imports: [StreamSlotComponent],
	selector: 'slot-page',
	standalone: true,
	template: \`
		<h1>Slot page</h1>
		<abs-stream-slot fallbackHtml="<p data-testid='slot-fallback'>slot loading</p>" id="late-slot" [resolve]="slotResolve"></abs-stream-slot>
		<button data-testid="count" type="button" (click)="count.set(count() + 1)">COUNT {{ count() }}</button>
	\`
})
export class SlotPage {
	readonly count = signal(0);

	readonly slotResolve = async () => {
		await new Promise((resolve) => setTimeout(resolve, 300));

		return '<section data-testid="slot">streamed content</section>';
	};
}
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './src/frontend/angular',
	buildDirectory: './build'
});
`,
	'package.json': JSON.stringify({
		name: 'angular-stream-slot-fixture',
		type: 'module'
	}),
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();
const page = (request: Request, collectStreamingSlots: boolean) =>
	handleAngularPageRequest({ collectStreamingSlots, indexPath: asset(manifest, 'SlotPageIndex'), pagePath: asset(manifest, 'SlotPage'), request });

export const server = new Elysia()
	.use(absolutejs)
	.get('/', ({ request }) => page(request, true))
	.get('/uncollected', ({ request }) => page(request, false))
	.get('/ready', async () => {
		await Bun.sleep(1);

		return 'ready';
	})
	.use(networking);
`,
	'src/frontend/angular/pages/slot-page.ts': PAGE_SOURCE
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

const collect = async (stream: ReadableStream<Uint8Array>) => {
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		const text = decoder.decode(chunk);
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
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-stream-slot-'));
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

const checkPage = async (path: string) => {
	const messages: string[] = [];
	const session = await openPage(url(path), {
		consoleLog: (message) => messages.push(message)
	});
	try {
		const { page } = session;
		page.on('pageerror', (error) =>
			messages.push(`pageerror: ${error.message}`)
		);
		await page
			.waitForFunction(
				`${textOf('slot')} === 'streamed content'`,
				undefined,
				{
					timeout: 15_000
				}
			)
			.catch(() => undefined);
		// Hydration must not put the fallback back afterwards.
		await page.waitForTimeout(800);
		const slot: unknown = await page.evaluate(textOf('slot'));
		const fallback: unknown = await page.evaluate(textOf('slot-fallback'));
		await page.getByTestId('count').click();
		await page
			.waitForFunction(`${textOf('count')} === 'COUNT 1'`, undefined, {
				timeout: 5_000
			})
			.catch(() => undefined);
		const count: unknown = await page.evaluate(textOf('count'));

		return { count, fallback, messages, slot };
	} finally {
		await session.close();
	}
};

describe(`Angular StreamSlot in the browser (${MODE})`, () => {
	test('the server streams the slot content after the shell', async () => {
		const html = await (await fetch(url('/'))).text();

		expect(html).toContain('streamed content');
	});

	test('the streamed content stays and the page hydrates', async () => {
		const result = await checkPage('/');

		expect({
			count: result.count,
			fallback: result.fallback,
			slot: result.slot
		}).toEqual({
			count: 'COUNT 1',
			fallback: undefined,
			slot: 'streamed content'
		});
	}, 60_000);

	/* Without a collector nothing is streamed: the slot keeps its
	 * fallback. The page used to skip bootstrapping whenever a slot was
	 * in it, so nothing on it ever responded. */
	test('without collectStreamingSlots the page still hydrates', async () => {
		const result = await checkPage('/uncollected');

		expect({
			count: result.count,
			fallback: result.fallback,
			slot: result.slot
		}).toEqual({
			count: 'COUNT 1',
			fallback: 'slot loading',
			slot: undefined
		});
	}, 60_000);
});
