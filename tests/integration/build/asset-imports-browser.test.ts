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

/* `import logo from './logo.png'` is the file's URL in every framework, on
 * the server and in the browser, under `absolute start` and `absolute dev`:
 * `/_assets/logo-<hash>.png`, served, the same in the markup the server
 * sends and the markup that hydrates.
 *
 * Before: Vue's build crashed (`logo.png.ts` read as a helper), Angular's
 * looked for `logo.png.js`, and React and Svelte rendered a path relative
 * to whichever bundle imported it (`./logo-x.png`, `../../../logo-x.png`),
 * for a file production never served (the server pass wrote it, so it was
 * listed as server-only). In dev, React's server render gave the image's
 * absolute path on disk. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
);
const FRAMEWORKS = ['react', 'svelte', 'vue', 'angular'] as const;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build',
	islands: { registry: './islands/registry.ts' },
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`,
	'angular/pages/ng-logo.ts': `import { Component } from '@angular/core';
import logo from '../../assets/logo.png';

@Component({
	selector: 'ng-logo',
	standalone: true,
	template: '<img id="logo" [src]="logo" alt="" />'
})
export class NgLogo {
	logo = logo;
}
`,
	'islands/NgIslandLogo.ts': `import { Component } from '@angular/core';
import logo from '../assets/logo.png';

@Component({
	selector: 'ng-island-logo',
	standalone: true,
	template: '<img class="island-logo" data-framework="angular" [src]="logo" alt="" />'
})
export class NgIslandLogo {
	logo = logo;
}
`,
	'islands/ReactIslandLogo.tsx': `import logo from '../assets/logo.png';

export const ReactIslandLogo = () => (
	<img alt="" className="island-logo" data-framework="react" src={logo} />
);
`,
	'islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { NgIslandLogo } from './NgIslandLogo';
import { ReactIslandLogo } from './ReactIslandLogo';
import SvelteIslandLogo from './SvelteIslandLogo.svelte';
import VueIslandLogo from './VueIslandLogo.vue';

export const islandRegistry = defineIslandRegistry({
	angular: { NgIslandLogo },
	react: { ReactIslandLogo },
	svelte: { SvelteIslandLogo },
	vue: { VueIslandLogo }
});
`,
	'islands/SvelteIslandLogo.svelte': `<script lang="ts">
	import logo from '../assets/logo.png';
</script>

<img alt="" class="island-logo" data-framework="svelte" src={logo} />
`,
	'islands/VueIslandLogo.vue': `<script setup lang="ts">
import logo from '../assets/logo.png';
</script>

<template>
	<img class="island-logo" data-framework="vue" :src="logo" alt="" />
</template>
`,
	'react/pages/ReactLogo.tsx': `import logo from '../../assets/logo.png';

export const ReactLogo = () => (
	<html lang="en">
		<head>
			<title>React</title>
		</head>
		<body>
			<img alt="" id="logo" src={logo} />
		</body>
	</html>
);
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { ReactLogo } from './react/pages/ReactLogo';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/react', ({ request }) =>
		handleReactPageRequest({
			index: asset(manifest, 'ReactLogoIndex'),
			Page: ReactLogo,
			request
		})
	)
	.get('/svelte', ({ request }) =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'SvelteLogoIndex'),
			pagePath: asset(manifest, 'SvelteLogo'),
			request
		})
	)
	.get('/vue', ({ request }) =>
		handleVuePageRequest({
			indexPath: asset(manifest, 'VueLogoIndex'),
			pagePath: asset(manifest, 'VueLogo'),
			props: {},
			request
		})
	)
	.get('/islands', ({ request }) =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'IslandLogosIndex'),
			pagePath: asset(manifest, 'IslandLogos'),
			request
		})
	)
	.get('/angular', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'NgLogoIndex'),
			pagePath: asset(manifest, 'NgLogo'),
			request
		})
	)
	.use(networking);
`,
	'svelte/pages/IslandLogos.svelte': `<script lang="ts">
	import Island from '@absolutejs/absolute/svelte/Island.svelte';
</script>

<main id="islands">
	<Island component="ReactIslandLogo" framework="react" hydrate="load" props={{}} />
	<Island component="SvelteIslandLogo" framework="svelte" hydrate="load" props={{}} />
	<Island component="VueIslandLogo" framework="vue" hydrate="load" props={{}} />
	<Island component="NgIslandLogo" framework="angular" hydrate="load" props={{}} />
</main>
`,
	'svelte/pages/SvelteLogo.svelte': `<script lang="ts">
	import logo from '../../assets/logo.png';
</script>

<img alt="" id="logo" src={logo} />
`,
	'vue/pages/VueLogo.vue': `<script setup lang="ts">
import logo from '../../assets/logo.png';
</script>

<template>
	<img id="logo" :src="logo" alt="" />
</template>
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

/* Processes whose command line names the app folder: the server child the
 * CLI spawned. */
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
	const root = await mkdtemp(join(tmpdir(), `absolute-assets-${mode}-`));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await mkdir(join(root, 'assets'), { recursive: true });
	await writeFile(join(root, 'assets', 'logo.png'), PNG);
	await linkNodeModules(root);
	const port = await getAvailablePort();
	const command =
		mode === 'start'
			? [
					'bun',
					CLI_ENTRY,
					'start',
					'server.ts',
					'--outdir',
					'start-build'
				]
			: ['bun', CLI_ENTRY, 'dev', 'server.ts'];
	const proc = Bun.spawn(command, {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: mode === 'start' ? 'production' : 'development',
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

	// Every page answering: dev builds each on its first request.
	const ready = async () => {
		const statuses = await Promise.all(
			[...FRAMEWORKS, 'islands'].map(async (path) => {
				const response = await fetch(`${baseUrl}/${path}`);

				return response.status;
			})
		);

		return statuses.every((status) => status === 200);
	};
	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			if (await ready()) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${mode} did not serve every page`);
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

const ASSET_URL = /^\/_assets\/logo-[a-z0-9]+\.png$/;

const describeMode = (mode: 'dev' | 'start') => {
	let app: RunningApp | undefined;

	beforeAll(async () => {
		await ensureDistBuild();
		app = await startApp(mode);
	}, 600_000);

	afterAll(async () => {
		await app?.stop();
	}, 60_000);

	describe(`an imported image under absolute ${mode}`, () => {
		test.each([...FRAMEWORKS])(
			'%s: the server sends its URL, the browser keeps it, and it loads',
			async (framework) => {
				if (!app) throw new Error('app is not running');
				const html = await (
					await fetch(`${app.baseUrl}/${framework}`)
				).text();
				const sent = /<img[^>]*\bsrc="([^"]+)"/.exec(html)?.[1];
				expect(sent).toMatch(ASSET_URL);

				const problems: string[] = [];
				const session = await openPage(`${app.baseUrl}/${framework}`, {
					waitUntil: 'load',
					onPage: (page) => {
						page.on('pageerror', (error) =>
							problems.push(error.message)
						);
						page.on('console', (message) => {
							if (message.type() === 'error')
								problems.push(message.text());
						});
					}
				});
				try {
					const { page } = session;
					// Hydration has run: give it a moment to complain.
					await page.waitForTimeout(1500);
					const image = await page.evaluate(() => {
						const element = document.querySelector('#logo');

						return element instanceof HTMLImageElement
							? {
									loaded:
										element.complete &&
										element.naturalWidth === 1,
									src: element.getAttribute('src')
								}
							: null;
					});
					expect(image).toEqual({ loaded: true, src: sent ?? null });
					expect(problems).toEqual([]);
				} finally {
					await session.close();
				}
			},
			60_000
		);

		test('an island of each framework: the server renders its URL, and hydration keeps it', async () => {
			if (!app) throw new Error('app is not running');
			const html = await (await fetch(`${app.baseUrl}/islands`)).text();
			const sent = [
				...html.matchAll(
					/<img[^>]*\bdata-framework="(\w+)"[^>]*>|<img[^>]*>/g
				)
			]
				.map(([tag]) => ({
					framework: /data-framework="(\w+)"/.exec(tag)?.[1],
					src: /\bsrc="([^"]+)"/.exec(tag)?.[1]
				}))
				.filter(({ framework }) => framework !== undefined)
				.sort((left, right) =>
					(left.framework ?? '').localeCompare(right.framework ?? '')
				);
			expect(sent.map(({ framework }) => framework)).toEqual([
				'angular',
				'react',
				'svelte',
				'vue'
			]);
			sent.forEach(({ src }) => expect(src).toMatch(ASSET_URL));

			const problems: string[] = [];
			const session = await openPage(`${app.baseUrl}/islands`, {
				waitUntil: 'load',
				onPage: (page) => {
					page.on('pageerror', (error) =>
						problems.push(error.message)
					);
					page.on('console', (message) => {
						if (message.type() === 'error')
							problems.push(message.text());
					});
				}
			});
			try {
				const { page } = session;
				await page.waitForTimeout(2000);
				const images = await page.evaluate(() =>
					[...document.querySelectorAll('img.island-logo')]
						.filter(
							(element) => element instanceof HTMLImageElement
						)
						.map((element) => ({
							framework: element.getAttribute('data-framework'),
							loaded:
								element.complete && element.naturalWidth === 1,
							src: element.getAttribute('src')
						}))
						.sort((left, right) =>
							(left.framework ?? '').localeCompare(
								right.framework ?? ''
							)
						)
				);
				expect(images).toEqual(
					sent.map(({ framework, src }) => ({
						framework: framework ?? null,
						loaded: true,
						src: src ?? null
					}))
				);
				expect(problems).toEqual([]);
			} finally {
				await session.close();
			}
		}, 60_000);
	});
};

describe('production', () => {
	describeMode('start');
});

describe('development', () => {
	describeMode('dev');
});
