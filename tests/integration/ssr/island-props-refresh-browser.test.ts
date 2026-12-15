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

/* A refresh gives islands their new props, and they keep their state.
 *
 * Every host — a React, Vue, Svelte and Angular page, and a page that does
 * not hydrate (`client: 'none'`, refreshed by a morph) — holds one island
 * of each framework. Each island shows the label its host passes it and
 * counts its own clicks. After the server's data changes and the page is
 * refreshed in place, every island shows the new label and still has its
 * clicks: the same instance, given new props.
 *
 * A real `absolute start` app, because an Angular page needs one (see
 * angular-persisted-island-browser for why). */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const FRAMEWORKS = ['react', 'vue', 'svelte', 'angular'] as const;
// An app ships its own htmx copy; the build serves it at /htmx/htmx.min.js.
const HTMX_SOURCE = await Bun.file(
	join(repoRoot, 'src', 'cli', 'htmx', 'htmx.min.js')
).text();

const capitalize = (value: string) =>
	value.charAt(0).toUpperCase() + value.slice(1);

/* The four islands, as each host writes them. */
const islandTags: Record<
	'angular' | 'jsx' | 'svelte' | 'vue',
	(props: string) => string
> = {
	angular: (props: string) =>
		FRAMEWORKS.map(
			(framework) =>
				`<absolute-island component="Count${capitalize(framework)}" framework="${framework}" [props]="${props}"></absolute-island>`
		).join('\n\t\t\t'),
	jsx: (props: string) =>
		FRAMEWORKS.map(
			(framework) =>
				`<Island component="Count${capitalize(framework)}" framework="${framework}" props={${props}} />`
		).join('\n\t\t\t\t\t'),
	svelte: (props: string) =>
		FRAMEWORKS.map(
			(framework) =>
				`<Island component="Count${capitalize(framework)}" framework="${framework}" props={${props}} />`
		).join('\n\t'),
	vue: (props: string) =>
		FRAMEWORKS.map(
			(framework) =>
				`<Island component="Count${capitalize(framework)}" framework="${framework}" :props="${props}" />`
		).join('\n\t\t')
};

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build',
	htmxDirectory: './htmx',
	islands: { registry: './islands/registry.ts' },
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`,
	'angular/pages/angular-host.ts': `import { Component, computed } from '@angular/core';
import { Island, usePageData } from '@absolutejs/absolute/angular';

@Component({
	imports: [Island],
	selector: 'angular-host',
	standalone: true,
	template: \`
		<main id="page">
			<p id="outside">outside v{{ data().version }}</p>
			<button id="refresh" type="button" (click)="refresh()">refresh</button>
			${islandTags.angular('islandProps()')}
		</main>
	\`
})
export class AngularHost {
	data = usePageData<{ version: number }>();
	islandProps = computed(() => ({ label: 'v' + this.data().version }));

	async refresh() {
		const { invalidate } = await import('@absolutejs/absolute/client');
		Reflect.set(window, '__outcome', await invalidate());
	}
}
`,
	'htmx/htmx.2.0.11.min.js': HTMX_SOURCE,
	/* An HTMX page: the swap brings the server's new markup for its
	   islands, and the \`persist\` key says each is the same island. */
	'htmx/pages/HtmxHost.html': `<!doctype html>
<html lang="en">
	<head>
		<title>HTMX host</title>
		<script src="/htmx/htmx.min.js"></script>
	</head>
	<body>
		<main id="page">
			<button id="refresh" hx-get="/zone" hx-target="#zone" hx-swap="innerHTML" type="button">refresh</button>
			<div id="zone">
				${FRAMEWORKS.map((framework) => `<absolute-island component="Count${capitalize(framework)}" framework="${framework}" persist="${framework}" props='{"label":"v1"}'></absolute-island>`).join('\n\t\t\t\t')}
			</div>
		</main>
	</body>
</html>
`,
	'islands/CountAngular.ts': `import { Component, Input, signal } from '@angular/core';

@Component({
	selector: 'count-angular',
	standalone: true,
	template: '<button data-count="angular" type="button" (click)="clicks.set(clicks() + 1)">angular {{ label }} {{ clicks() }}</button>'
})
export class CountAngular {
	@Input() label = '';
	clicks = signal(0);
}
`,
	'islands/CountReact.tsx': `import { useState } from 'react';

export const CountReact = ({ label }: { label: string }) => {
	const [clicks, setClicks] = useState(0);

	return <button data-count="react" onClick={() => setClicks(clicks + 1)} type="button">{\`react \${label} \${clicks}\`}</button>;
};
`,
	'islands/CountSvelte.svelte': `<script lang="ts">
	let { label }: { label: string } = $props();
	let clicks = $state(0);
</script>

<button data-count="svelte" onclick={() => (clicks += 1)} type="button">svelte {label} {clicks}</button>
`,
	'islands/CountVue.vue': `<script setup lang="ts">
import { ref } from 'vue';

defineProps<{ label: string }>();
const clicks = ref(0);
</script>

<template>
	<button data-count="vue" type="button" @click="clicks += 1">vue {{ label }} {{ clicks }}</button>
</template>
`,
	/* On the page that does not hydrate, the refresh is started from an
	   island: the page itself runs no script. */
	'islands/Refresher.tsx': `import { invalidate } from '@absolutejs/absolute/client';

export const Refresher = () => (
	<button id="refresh" onClick={async () => Reflect.set(window, '__outcome', await invalidate())} type="button">refresh</button>
);
`,
	'islands/registry.ts': `import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import { CountAngular } from './CountAngular';
import { CountReact } from './CountReact';
import CountSvelte from './CountSvelte.svelte';
import CountVue from './CountVue.vue';
import { Refresher } from './Refresher';

export const islandRegistry = defineIslandRegistry({
	angular: { CountAngular },
	react: { CountReact, Refresher },
	svelte: { CountSvelte },
	vue: { CountVue }
});
`,
	'package.json': `{ "name": "island-props-refresh-app", "private": true, "type": "module" }
`,
	'react/pages/PlainHost.tsx': `import { Island } from '@absolutejs/absolute/react';

export const PlainHost = ({ version }: { version: number }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Plain host</title>
		</head>
		<body>
			<main id="page">
				<p id="outside">outside v{version}</p>
				<Island component="Refresher" framework="react" props={{}} />
				${islandTags.jsx("{ label: 'v' + version }")}
			</main>
		</body>
	</html>
);
`,
	'react/pages/ReactHost.tsx': `import { Island } from '@absolutejs/absolute/react';
import { invalidate } from '@absolutejs/absolute/client';

export const ReactHost = ({ version }: { version: number }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>React host</title>
		</head>
		<body>
			<main id="page">
				<p id="outside">outside v{version}</p>
				<button id="refresh" onClick={async () => Reflect.set(window, '__outcome', await invalidate())} type="button">refresh</button>
				${islandTags.jsx("{ label: 'v' + version }")}
			</main>
		</body>
	</html>
);
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, handleHTMXPageRequest, networking, prepare } from '@absolutejs/absolute';
import { renderIslandMarkup } from '@absolutejs/absolute/islands';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import { PlainHost } from './react/pages/PlainHost';
import { ReactHost } from './react/pages/ReactHost';
import { islandRegistry } from './islands/registry';

const { absolutejs, manifest } = await prepare();

let version = 1;

export const server = new Elysia()
	.use(absolutejs)
	.get('/react', ({ request }) =>
		handleReactPageRequest({
			index: asset(manifest, 'ReactHostIndex'),
			Page: ReactHost,
			props: { version },
			request
		})
	)
	.get('/plain', ({ request }) =>
		handleReactPageRequest({
			client: 'none',
			Page: PlainHost,
			props: { version },
			request
		})
	)
	.get('/vue', ({ request }) =>
		handleVuePageRequest({
			indexPath: asset(manifest, 'VueHostIndex'),
			pagePath: asset(manifest, 'VueHost'),
			props: { version },
			request
		})
	)
	.get('/svelte', ({ request }) =>
		handleSveltePageRequest({
			indexPath: asset(manifest, 'SvelteHostIndex'),
			pagePath: asset(manifest, 'SvelteHost'),
			props: { version },
			request
		})
	)
	.get('/angular', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'AngularHostIndex'),
			pagePath: asset(manifest, 'AngularHost'),
			request,
			requestContext: { version }
		})
	)
	.get('/htmx', () => handleHTMXPageRequest(asset(manifest, 'HtmxHost')))
	.get('/zone', async () => {
		const markup = await Promise.all(
			${JSON.stringify(FRAMEWORKS)}.map((framework) =>
				renderIslandMarkup(islandRegistry, {
					component: 'Count' + framework.charAt(0).toUpperCase() + framework.slice(1),
					framework,
					persist: framework,
					props: { label: 'v' + version }
				})
			)
		);

		return new Response(markup.join(''), {
			headers: { 'Content-Type': 'text/html; charset=utf-8' }
		});
	})
	.post('/version/:value', ({ params }) => {
		version = Number(params.value);

		return { version };
	})
	.use(networking);
`,
	'svelte/pages/SvelteHost.svelte': `<script lang="ts">
	import Island from '@absolutejs/absolute/svelte/Island.svelte';
	import { invalidate } from '@absolutejs/absolute/client';

	let { version }: { version: number } = $props();
	const refresh = async () => {
		Reflect.set(window, '__outcome', await invalidate());
	};
</script>

<main id="page">
	<p id="outside">outside v{version}</p>
	<button id="refresh" type="button" onclick={refresh}>refresh</button>
	${islandTags.svelte("{ label: 'v' + version }")}
</main>
`,
	/* As create-absolutejs writes it for a project with Angular: an
	   Angular island's \`@Input()\` is a TypeScript decorator. */
	'tsconfig.json': `{
	"compilerOptions": {
		"experimentalDecorators": true,
		"jsx": "react-jsx",
		"module": "ESNext",
		"moduleResolution": "bundler",
		"strict": true,
		"target": "ESNext"
	}
}
`,
	'vue/pages/VueHost.vue': `<script setup lang="ts">
import { Island } from '@absolutejs/absolute/vue';
import { invalidate } from '@absolutejs/absolute/client';

const props = defineProps<{ version: number }>();
const refresh = async () => {
	Reflect.set(window, '__outcome', await invalidate());
};
</script>

<template>
	<main id="page">
		<p id="outside">outside v{{ props.version }}</p>
		<button id="refresh" type="button" @click="refresh">refresh</button>
		${islandTags.vue("{ label: 'v' + props.version }")}
	</main>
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
	const root = await mkdtemp(join(tmpdir(), 'absolute-island-props-'));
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

	for (let attempt = 0; attempt < 360; attempt += 1) {
		if (proc.exitCode !== null) break;
		try {
			if ((await fetch(`${baseUrl}/react`)).ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error('absolute start did not serve /react');
};

let app: Awaited<ReturnType<typeof startApp>> | undefined;

beforeAll(async () => {
	await ensureDistBuild();
	app = await startApp();
}, 600_000);

afterAll(async () => {
	await app?.stop();
});

const countText = (page: Page, framework: string) =>
	page.evaluate(
		(name) =>
			document
				.querySelector(`[data-count="${name}"]`)
				?.textContent?.trim() ?? '',
		framework
	);

const waitForCounts = (page: Page, label: string, clicks: number) =>
	page.waitForFunction(
		({ expected, frameworks }) =>
			frameworks.every(
				(framework) =>
					document
						.querySelector(`[data-count="${framework}"]`)
						?.textContent?.trim() === `${framework} ${expected}`
			),
		{ expected: `${label} ${clicks}`, frameworks: [...FRAMEWORKS] },
		{ timeout: 15_000 }
	);

describe.each([
	['a React page', '/react'],
	['a Vue page', '/vue'],
	['a Svelte page', '/svelte'],
	['an Angular page', '/angular'],
	['a page that does not hydrate', '/plain'],
	['an HTMX page, across a swap', '/htmx']
] as const)('islands on %s', (_host, path) => {
	test('a refresh gives every island its new props, and each keeps its state', async () => {
		if (!app) throw new Error('fixture app is not running');
		const { baseUrl } = app;
		await fetch(`${baseUrl}/version/1`, { method: 'POST' });

		const errors: string[] = [];
		const messages: string[] = [];
		const session = await openPage(`${baseUrl}${path}`, {
			consoleLog: (message) => messages.push(message),
			onPage: (page) => {
				page.on('pageerror', (error) => errors.push(error.message));
			}
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				(count) =>
					document.querySelectorAll(
						'[data-island="true"][data-hydrated="true"]'
					).length >= count,
				FRAMEWORKS.length,
				{ timeout: 30_000 }
			);
			for (const framework of FRAMEWORKS) {
				await page.click(`[data-count="${framework}"]`);
				await page.click(`[data-count="${framework}"]`);
			}
			await waitForCounts(page, 'v1', 2);

			await page.evaluate(() =>
				Reflect.set(window, '__sameDocument', true)
			);
			await fetch(`${baseUrl}/version/2`, { method: 'POST' });
			await page.click('#refresh');
			// The HTMX page swaps its islands' markup instead.
			if (path !== '/htmx') {
				await page.waitForFunction(
					() => Reflect.get(window, '__outcome') !== undefined,
					undefined,
					{ timeout: 15_000 }
				);
				expect(
					await page.evaluate(() => Reflect.get(window, '__outcome'))
				).toBe('updated');
				expect((await page.textContent('#outside'))?.trim()).toBe(
					'outside v2'
				);
			}
			await waitForCounts(page, 'v2', 2).catch(() => undefined);
			const counts = await Promise.all(
				FRAMEWORKS.map((framework) => countText(page, framework))
			);
			expect(counts).toEqual(
				FRAMEWORKS.map((framework) => `${framework} v2 2`)
			);
			// Still the same instances: one more click counts on.
			await page.click('[data-count="react"]');
			await page.waitForFunction(
				() =>
					document
						.querySelector('[data-count="react"]')
						?.textContent?.trim() === 'react v2 3'
			);
			// One live island each: no copy left hydrating beside it.
			expect(
				await page.evaluate(
					() => document.querySelectorAll('[data-count]').length
				)
			).toBe(FRAMEWORKS.length);
			expect(
				await page.evaluate(() => Reflect.get(window, '__sameDocument'))
			).toBe(true);
			expect(errors).toEqual([]);
			expect(
				messages.filter((message) =>
					/hydrat|mismatch|\[Vue warn\]|NG0\d+|\[islands\]/i.test(
						message
					)
				)
			).toEqual([]);
		} finally {
			await session.close();
		}
	}, 120_000);
});
