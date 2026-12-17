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

/* `import Logo from './logo.svg?component'` is the SVG as a component of
 * the importing file's framework, as `@svgr` gives a Next app, in React,
 * Svelte, Vue and Angular, pages and islands, under `absolute start` and
 * `absolute dev`: the server renders the file's `<svg>` (its contents, its
 * attributes, the caller's class joined to its own) and hydration keeps
 * it. The same file imported plainly, beside it, is still its URL. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const SVG = `<?xml version="1.0" encoding="UTF-8"?>
<!-- exported by a design tool -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" class="brand"><rect data-mark="logo" width="10" height="10" fill="#c00"/></svg>
`;
const FRAMEWORKS = ['react', 'svelte', 'vue', 'angular'] as const;

const SERVER = `import { Elysia } from 'elysia';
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
`;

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
import Logo from '../../assets/logo.svg?component';
import logoUrl from '../../assets/logo.svg';

@Component({
	imports: [Logo],
	selector: 'ng-logo',
	standalone: true,
	template: '<logo-svg data-logo="angular"></logo-svg><img id="logo-url" [src]="logoUrl" alt="" />'
})
export class NgLogo {
	logoUrl = logoUrl;
}
`,
	'islands/NgIslandLogo.ts': `import { Component } from '@angular/core';
import Logo from '../assets/logo.svg?component';

@Component({
	imports: [Logo],
	selector: 'ng-island-logo',
	standalone: true,
	template: '<logo-svg data-logo="angular"></logo-svg>'
})
export class NgIslandLogo {}
`,
	'islands/ReactIslandLogo.tsx': `import Logo from '../assets/logo.svg?component';

export const ReactIslandLogo = () => <Logo className="logo" data-logo="react" />;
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
	import Logo from '../assets/logo.svg?component';
</script>

<Logo class="logo" data-logo="svelte" />
`,
	'islands/VueIslandLogo.vue': `<script setup lang="ts">
import Logo from '../assets/logo.svg?component';
</script>

<template>
	<Logo class="logo" data-logo="vue" />
</template>
`,
	'react/pages/ReactLogo.tsx': `import Logo from '../../assets/logo.svg?component';
import logoUrl from '../../assets/logo.svg';

export const ReactLogo = () => (
	<html lang="en">
		<head>
			<title>React</title>
		</head>
		<body>
			<Logo className="logo" data-logo="react" />
			<img alt="" id="logo-url" src={logoUrl} />
		</body>
	</html>
);
`,
	'server.ts': SERVER,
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
	import Logo from '../../assets/logo.svg?component';
	import logoUrl from '../../assets/logo.svg';
</script>

<Logo class="logo" data-logo="svelte" />
<img alt="" id="logo-url" src={logoUrl} />
`,
	'vue/pages/VueLogo.vue': `<script setup lang="ts">
import Logo from '../../assets/logo.svg?component';
import logoUrl from '../../assets/logo.svg';
</script>

<template>
	<Logo class="logo" data-logo="vue" />
	<img id="logo-url" :src="logoUrl" alt="" />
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
	const root = await mkdtemp(join(tmpdir(), `absolute-svg-${mode}-`));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await mkdir(join(root, 'assets'), { recursive: true });
	await writeFile(join(root, 'assets', 'logo.svg'), SVG);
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

const ASSET_URL = /^\/_assets\/logo-[a-z0-9]+\.svg$/;

/* The rendered logos: each framework's element, and the `<svg>` (its own
 * element, or the one inside Angular's `<logo-svg>`). */
const readLogos = () =>
	[...document.querySelectorAll('[data-logo]')]
		.map((element) => {
			const svg =
				element instanceof SVGSVGElement
					? element
					: element.querySelector('svg');

			return {
				className: svg?.getAttribute('class') ?? null,
				framework: element.getAttribute('data-logo'),
				mark:
					svg?.querySelector('rect')?.getAttribute('data-mark') ??
					null,
				viewBox: svg?.getAttribute('viewBox') ?? null
			};
		})
		.sort((left, right) =>
			(left.framework ?? '').localeCompare(right.framework ?? '')
		);

const expectedLogo = (framework: string) => ({
	// Angular's caller attributes land on its host element, `<logo-svg>`.
	className: framework === 'angular' ? 'brand' : 'brand logo',
	framework,
	mark: 'logo',
	viewBox: '0 0 10 10'
});

const openWatched = async (url: string) => {
	const problems: string[] = [];
	const session = await openPage(url, {
		waitUntil: 'load',
		onPage: (page) => {
			page.on('pageerror', (error) => problems.push(error.message));
			page.on('console', (message) => {
				if (message.type() === 'error') problems.push(message.text());
			});
		}
	});

	return { problems, session };
};

const describeMode = (mode: 'dev' | 'start') => {
	let app: RunningApp | undefined;

	beforeAll(async () => {
		await ensureDistBuild();
		app = await startApp(mode);
	}, 600_000);

	afterAll(async () => {
		await app?.stop();
	}, 60_000);

	describe(`an SVG imported as a component under absolute ${mode}`, () => {
		test.each([...FRAMEWORKS])(
			'%s: the server renders the SVG, hydration keeps it, and the plain import is still its URL',
			async (framework) => {
				if (!app) throw new Error('app is not running');
				const html = await (
					await fetch(`${app.baseUrl}/${framework}`)
				).text();
				expect(html).toContain('data-mark="logo"');
				expect(html).not.toContain('exported by a design tool');
				const sent = /<img[^>]*\bsrc="([^"]+)"/.exec(html)?.[1];
				expect(sent).toMatch(ASSET_URL);

				const { problems, session } = await openWatched(
					`${app.baseUrl}/${framework}`
				);
				try {
					const { page } = session;
					await page.waitForTimeout(1500);
					expect(await page.evaluate(readLogos)).toEqual([
						expectedLogo(framework)
					]);
					expect(
						await page.evaluate(() =>
							document
								.querySelector('#logo-url')
								?.getAttribute('src')
						)
					).toBe(sent ?? null);
					expect(problems).toEqual([]);
				} finally {
					await session.close();
				}
			},
			60_000
		);

		test('an island of each framework: the server renders the SVG, and hydration keeps it', async () => {
			if (!app) throw new Error('app is not running');
			const html = await (await fetch(`${app.baseUrl}/islands`)).text();
			expect(html.match(/data-mark="logo"/g)?.length).toBe(4);

			const { problems, session } = await openWatched(
				`${app.baseUrl}/islands`
			);
			try {
				const { page } = session;
				await page.waitForTimeout(2000);
				expect(await page.evaluate(readLogos)).toEqual(
					['angular', 'react', 'svelte', 'vue'].map(expectedLogo)
				);
				expect(problems).toEqual([]);
			} finally {
				await session.close();
			}
		}, 60_000);
	});
};

describe('absolute start', () => {
	describeMode('start');
});

describe('absolute dev', () => {
	describeMode('dev');
});
