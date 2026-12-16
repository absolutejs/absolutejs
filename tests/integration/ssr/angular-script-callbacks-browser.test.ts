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

/* Angular's `<absolute-script>`, as the published package ships it:
 * `(loaded)` once the script has loaded, `(ready)` then, `(failed)` when
 * it does not. The page is server rendered and hydrated, and loads one
 * script that counts its runs and one that 404s. The same contract in
 * React, Svelte and Vue: build/script-callbacks-browser.test.ts. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build'
});
`,
	'angular/pages/ng-script-page.ts': `import { Component } from '@angular/core';
import { ScriptComponent } from '@absolutejs/absolute/angular/components';

@Component({
	imports: [ScriptComponent],
	selector: 'ng-script-page',
	standalone: true,
	template: \`
		<main id="angular-page">
			<absolute-script src="/widget.js" (loaded)="push('load')" (ready)="push('ready')" />
			<absolute-script src="/broken.js" (failed)="push('error')" />
		</main>
	\`
})
export class NgScriptPage {
	push(event: string) {
		const events: string[] = Reflect.get(window, '__events') ?? [];
		events.push(event);
		Reflect.set(window, '__events', events);
	}
}
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/widget.js', () =>
		new Response('window.__widget = (window.__widget || 0) + 1;', {
			headers: { 'content-type': 'text/javascript' }
		})
	)
	.get('/angular', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'NgScriptPageIndex'),
			pagePath: asset(manifest, 'NgScriptPage'),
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

const startApp = async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-angular-script-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	const proc = Bun.spawn(
		['bun', CLI_ENTRY, 'start', 'server.ts', '--outdir', 'start-build'],
		{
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
		}
	);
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
			const response = await fetch(`${baseUrl}/angular`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error('absolute start did not serve /angular');
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

let app: RunningApp | undefined;

beforeAll(async () => {
	await ensureDistBuild();
	app = await startApp();
}, 600_000);

afterAll(async () => {
	await app?.stop();
}, 60_000);

describe('<absolute-script> on an Angular page', () => {
	test('tells the page its script loaded, then that it is ready, and that the broken one failed', async () => {
		if (!app) throw new Error('app is not running');
		const pageErrors: string[] = [];
		const session = await openPage(`${app.baseUrl}/angular`, {
			waitUntil: 'load',
			onPage: (page) =>
				page.on('pageerror', (error) => pageErrors.push(error.message))
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() => {
					const events: unknown = Reflect.get(window, '__events');

					return Array.isArray(events) && events.length >= 3;
				},
				undefined,
				{ timeout: 30_000 }
			);
			const state = await page.evaluate(() => ({
				events: [...(Reflect.get(window, '__events') ?? [])].sort(),
				scripts: document.querySelectorAll(
					'script[data-absolute-script="/widget.js"]'
				).length,
				widget: Reflect.get(window, '__widget')
			}));
			expect(state).toEqual({
				events: ['error', 'load', 'ready'],
				scripts: 1,
				widget: 1
			});
			expect(pageErrors).toEqual([]);
		} finally {
			await session.close();
		}
	}, 60_000);
});
