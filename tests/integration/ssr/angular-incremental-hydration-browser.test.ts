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
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { getAvailablePort } from '../../helpers/ports';

/* Incremental hydration on an Angular page: `@defer (hydrate on
 * interaction)` and `@defer (hydrate on viewport)`. Each block's server
 * HTML is there from the first byte; in a production build its component
 * code is not downloaded until the trigger fires, and then the block
 * hydrates in place. The click that fires `on interaction` is replayed
 * into the hydrated component (event replay), so it is not lost. Dev
 * serves every module unbundled, so there only the behaviour is checked.
 *
 * `hydrate never` has its own suite (angular-hydrate-never-browser). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const INTERACTION_MARKER = 'INTERACTION_BLOCK_MARKER_7c2d';
const VIEWPORT_MARKER = 'VIEWPORT_BLOCK_MARKER_3e9a';

const counter = (
	selector: string,
	className: string,
	marker: string
) => `import { Component, signal } from '@angular/core';

@Component({
	selector: '${selector}',
	standalone: true,
	template: \`<button class="${selector}" (click)="clicks.set(clicks() + 1)">clicks {{ clicks() }}</button>\`
})
export class ${className} {
	readonly marker = '${marker}';
	clicks = signal(0);
}
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build'
});
`,
	'angular/components/interaction-counter.ts': counter(
		'interaction-counter',
		'InteractionCounter',
		INTERACTION_MARKER
	),
	'angular/components/viewport-counter.ts': counter(
		'viewport-counter',
		'ViewportCounter',
		VIEWPORT_MARKER
	),
	'angular/pages/page.ts': `import { Component } from '@angular/core';
import { InteractionCounter } from '../components/interaction-counter';
import { ViewportCounter } from '../components/viewport-counter';

@Component({
	selector: 'incremental-page',
	standalone: true,
	imports: [InteractionCounter, ViewportCounter],
	template: \`
		<main>
			@defer (hydrate on interaction) {
				<interaction-counter />
			}
			<div style="height: 3000px">spacer</div>
			@defer (hydrate on viewport) {
				<viewport-counter />
			}
		</main>
	\`
})
export class IncrementalPageComponent {}
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/page', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'PageIndex'),
			pagePath: asset(manifest, 'Page'),
			request
		})
	)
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

const createApp = async (name: string) => {
	const root = await mkdtemp(
		join(tmpdir(), `absolute-angular-incremental-${name}-`)
	);
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);

	return root;
};

/* Processes whose command line names the app folder: the server child that
 * `absolute dev` / `absolute start` spawned. */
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

const startApp = async (mode: 'dev' | 'start') => {
	const root = await createApp(mode);
	const port = await getAvailablePort();
	const args =
		mode === 'dev'
			? ['bun', CLI_ENTRY, 'dev', 'server.ts']
			: [
					'bun',
					CLI_ENTRY,
					'start',
					'server.ts',
					'--outdir',
					'start-build'
				];
	const proc = Bun.spawn(args, {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: mode === 'dev' ? 'development' : 'production',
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
			// Dev builds Angular pages on first request, so wait for the
			// page itself rather than the server socket.
			const response = await fetch(`${baseUrl}/page`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${mode} did not serve /page`);
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

const textOf = (page: Page, selector: string) =>
	page.evaluate(
		(target) => document.querySelector(target)?.textContent?.trim() ?? '',
		selector
	);

const waitForText = (page: Page, selector: string, text: string) =>
	page.waitForFunction(
		([target, expected]) =>
			document.querySelector(target)?.textContent?.trim() === expected,
		[selector, text] as const,
		{ timeout: 10_000 }
	);

const check = async (baseUrl: string, mode: 'dev' | 'start') => {
	const html = await (await fetch(`${baseUrl}/page`)).text();
	expect(html).toContain('class="interaction-counter"');
	expect(html).toContain('class="viewport-counter"');
	const scripts: string[] = [];
	const errors: string[] = [];
	const messages: string[] = [];
	const loaded = (marker: string) =>
		scripts.some((script) => script.includes(marker));
	const session = await openPage(`${baseUrl}/page`, {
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
		await page.waitForLoadState('networkidle');
		expect(await textOf(page, '.interaction-counter')).toBe('clicks 0');
		if (mode === 'start') {
			expect(loaded(INTERACTION_MARKER)).toBe(false);
			expect(loaded(VIEWPORT_MARKER)).toBe(false);
		}

		// The first click hydrates the block and is replayed into it.
		await page.click('.interaction-counter');
		await waitForText(page, '.interaction-counter', 'clicks 1');
		await page.click('.interaction-counter');
		await waitForText(page, '.interaction-counter', 'clicks 2');
		if (mode === 'start') {
			expect(loaded(INTERACTION_MARKER)).toBe(true);
			expect(loaded(VIEWPORT_MARKER)).toBe(false);
		}

		await page.locator('.viewport-counter').scrollIntoViewIfNeeded();
		if (mode === 'start') {
			const deadline = Date.now() + 10_000;
			while (!loaded(VIEWPORT_MARKER) && Date.now() < deadline) {
				// eslint-disable-next-line no-await-in-loop
				await Bun.sleep(100);
			}
			expect(loaded(VIEWPORT_MARKER)).toBe(true);
		}
		await page.click('.viewport-counter');
		await waitForText(page, '.viewport-counter', 'clicks 1');

		expect(errors).toEqual([]);
		expect(
			messages.filter((message) =>
				/NG0\d+|hydrat.*(mismatch|error)/i.test(message)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

describe('incremental hydration on an Angular page', () => {
	let app: RunningApp | undefined;
	beforeAll(async () => {
		await ensureDistBuild();
	}, 600_000);
	afterAll(async () => {
		await app?.stop();
	});

	test('absolute start', async () => {
		app = await startApp('start');
		await check(app.baseUrl, 'start');
		await app.stop();
		app = undefined;
	}, 600_000);

	test('absolute dev', async () => {
		app = await startApp('dev');
		await check(app.baseUrl, 'dev');
		await app.stop();
		app = undefined;
	}, 600_000);
});
