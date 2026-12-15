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

/* `@defer (hydrate never)` on an Angular page: the block's server HTML
 * stays, the rest of the page hydrates and stays interactive, and in a
 * production build the block's component code is never downloaded. Dev
 * serves every source module unbundled, so there the module loads but the
 * block still never hydrates.
 *
 * The block has to reach Angular's compiler as written: the framework
 * lowers other `@defer` blocks into streaming slots, which made the
 * component an eager dependency of the page. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const MARKER = 'HEAVY_SERVER_ONLY_MARKER_4b1f';

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build'
});
`,
	'angular/components/heavy.ts': `import { Component } from '@angular/core';

@Component({
	selector: 'heavy-article',
	standalone: true,
	template: \`<article id="heavy">{{ text }}</article>\`
})
export class HeavyArticle {
	text = '${MARKER} server text';
}
`,
	'angular/pages/page.ts': `import { Component, signal } from '@angular/core';
import { HeavyArticle } from '../components/heavy';

@Component({
	selector: 'never-page',
	standalone: true,
	imports: [HeavyArticle],
	template: \`
		<main>
			<button id="count" (click)="count.set(count() + 1)">count {{ count() }}</button>
			@defer (hydrate never) {
				<heavy-article />
			}
		</main>
	\`
})
export class NeverPageComponent {
	count = signal(0);
}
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
		join(tmpdir(), `absolute-angular-hydrate-never-${name}-`)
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

const check = async (baseUrl: string, mode: 'dev' | 'start') => {
	const html = await (await fetch(`${baseUrl}/page`)).text();
	expect(html).toContain(`${MARKER} server text`);
	const scripts: string[] = [];
	const errors: string[] = [];
	const messages: string[] = [];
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
		await page.waitForFunction(() =>
			document.querySelector('#count')?.textContent?.includes('count 0')
		);
		await Bun.sleep(500);
		await page.click('#count');
		await page.click('#count');
		await page.waitForFunction(
			() =>
				document
					.querySelector('#count')
					?.textContent?.includes('count 2'),
			undefined,
			{ timeout: 10_000 }
		);
		await Bun.sleep(300);
		const article = await page.textContent('#heavy');
		expect(article).toContain(`${MARKER} server text`);
		expect(errors).toEqual([]);
		expect(messages.filter((message) => /NG0\d+/.test(message))).toEqual(
			[]
		);
		if (mode === 'start') {
			expect(scripts.filter((script) => script.includes(MARKER))).toEqual(
				[]
			);
		}
	} finally {
		await session.close();
	}
};

describe('@defer (hydrate never) on an Angular page', () => {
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
