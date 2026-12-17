import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { linkNodeModules } from '../../helpers/fileRoutesFixture';
import { getAvailablePort } from '../../helpers/ports';

/* An `.mdx` file is a page of its folder's framework, and an `.mdx` import
 * is a component of its importer's, in React, Svelte, Vue and Angular,
 * under `absolute start` and `absolute dev`. Each page's markdown renders
 * on the server (front matter, an expression, a code block whose `{`, `}`
 * and `@` are text), the component it uses is that framework's and
 * hydrates (its button counts), and a page importing `message.mdx`
 * renders it inside its own markup. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const FRAMEWORKS = ['react', 'svelte', 'vue', 'angular'] as const;

const MESSAGE = `Hello from **message.mdx**.
`;

const docPage = (
	framework: string,
	componentImport: string,
	use: string
) => `---
title: ${framework} doc
---
${componentImport}
export const answer = 2 + 3;

# {frontmatter.title}

The answer is {answer}, and *markdown* works.

${use}

\`\`\`js
const value = { at: '@home' };
\`\`\`
`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	angularDirectory: './angular',
	buildDirectory: './build',
	fileRoutes: { output: './routes.gen.ts' },
	reactDirectory: './react',
	svelteDirectory: './svelte',
	vueDirectory: './vue'
});
`,
	'angular/components/counter.ts': `import { Component, input, signal } from '@angular/core';

@Component({
	selector: 'app-counter',
	standalone: true,
	template: '<button type="button" data-counter (click)="count.set(count() + 1)">{{ count() }}</button>'
})
export class Counter {
	start = input(0);
	count = signal(0);
	ngOnInit() {
		this.count.set(this.start());
	}
}
`,
	'angular/content/message.mdx': MESSAGE,
	'angular/routes/angular-doc.mdx': docPage(
		'angular',
		"import { Counter } from '../components/counter';",
		'<Counter start={2} />'
	),
	'angular/routes/angular-import.ts': `import { Component } from '@angular/core';
import Message from '../content/message.mdx';

@Component({
	imports: [Message],
	selector: 'angular-import',
	standalone: true,
	template: '<section data-imported="angular"><message-mdx></message-mdx></section>'
})
export class AngularImport {}
`,
	'package.json': `{ "name": "mdx-pages-app", "private": true, "type": "module" }
`,
	'react/components/Counter.tsx': `import { useState } from 'react';

export const Counter = ({ start }: { start: number }) => {
	const [count, setCount] = useState(start);

	return (
		<button type="button" data-counter onClick={() => setCount(count + 1)}>
			{count}
		</button>
	);
};
`,
	'react/content/message.mdx': MESSAGE,
	'react/pages/ReactPage.mdx': docPage(
		'react page',
		"import { Counter } from '../components/Counter';",
		'<Counter start={2} />'
	),
	'react/routes/layout.tsx': `import type { ReactNode } from 'react';

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<title>MDX</title>
			</head>
			<body>{children}</body>
		</html>
	);
}
`,
	'react/routes/react-doc.mdx': docPage(
		'react',
		"import { Counter } from '../components/Counter';",
		'<Counter start={2} />'
	),
	'react/routes/react-import.tsx': `import Message from '../content/message.mdx';

export default function ReactImport() {
	return (
		<section data-imported="react">
			<Message />
		</section>
	);
}
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, fileRoutes, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import ReactPage from './react/pages/ReactPage.mdx';
import { routeTree } from './routes.gen';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/react-page', ({ request }) =>
		handleReactPageRequest({
			index: asset(manifest, 'ReactPageIndex'),
			Page: ReactPage,
			request
		})
	)
	.use(fileRoutes(routeTree, manifest))
	.use(networking);
`,
	'svelte/components/Counter.svelte': `<script lang="ts">
	let { start }: { start: number } = $props();
	let count = $state(start);
</script>

<button type="button" data-counter onclick={() => (count += 1)}>{count}</button>
`,
	'svelte/content/message.mdx': MESSAGE,
	'svelte/routes/svelte-doc.mdx': docPage(
		'svelte',
		"import Counter from '../components/Counter.svelte';",
		'<Counter start={2} />'
	),
	'svelte/routes/svelte-import.svelte': `<script lang="ts">
	import Message from '../content/message.mdx';
</script>

<section data-imported="svelte"><Message /></section>
`,
	'vue/components/Counter.vue': `<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{ start: number }>();
const count = ref(props.start);
</script>

<template>
	<button type="button" data-counter @click="count += 1">{{ count }}</button>
</template>
`,
	'vue/content/message.mdx': MESSAGE,
	'vue/routes/vue-doc.mdx': docPage(
		'vue',
		"import Counter from '../components/Counter.vue';",
		'<Counter start={2} />'
	),
	'vue/routes/vue-import.vue': `<script setup lang="ts">
import Message from '../content/message.mdx';
</script>

<template>
	<section data-imported="vue"><Message /></section>
</template>
`
};

const PATHS = [
	...FRAMEWORKS.flatMap((framework) => [
		`${framework}-doc`,
		`${framework}-import`
	]),
	'react-page'
];

const killSurvivors = async (root: string) => {
	const found = Bun.spawnSync(['pgrep', '-f', root]);
	new TextDecoder()
		.decode(found.stdout)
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
	const root = await mkdtemp(join(tmpdir(), `absolute-mdx-${mode}-`));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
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
			PATHS.map(async (path) => {
				const response = await fetch(`${baseUrl}/${path}`);

				return response.status;
			})
		);

		return statuses.every((status) => status === 200);
	};
	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			if (await ready()) return { baseUrl, root, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${mode} did not serve every page`);
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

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

const readDoc = () => ({
	code: document.querySelector('pre code')?.textContent ?? null,
	counter: document.querySelector('[data-counter]')?.textContent?.trim(),
	emphasis: document.querySelector('p em')?.textContent ?? null,
	heading: document.querySelector('h1')?.textContent ?? null,
	paragraph: document.querySelector('h1 + p')?.textContent ?? null
});

const describeMode = (mode: 'dev' | 'start') => {
	let app: RunningApp | undefined;

	beforeAll(async () => {
		await ensureDistBuild();
		app = await startApp(mode);
	}, 600_000);

	afterAll(async () => {
		await app?.stop();
	}, 60_000);

	describe(`MDX under absolute ${mode}`, () => {
		test.each([
			...FRAMEWORKS.map((framework) => [`${framework}-doc`, framework]),
			['react-page', 'react page']
		])(
			'%s: an MDX page renders on the server, and its component hydrates',
			async (path, title) => {
				if (!app) throw new Error('app is not running');
				// React separates adjacent text with `<!-- -->`.
				const html = (
					await (await fetch(`${app.baseUrl}/${path}`)).text()
				).replace(/<!--.*?-->/g, '');
				expect(html).toContain(`${title} doc`);
				expect(html).toContain('The answer is 5');

				const { problems, session } = await openWatched(
					`${app.baseUrl}/${path}`
				);
				try {
					const { page } = session;
					await page.waitForSelector('[data-counter]');
					await page.waitForTimeout(1500);
					expect(await page.evaluate(readDoc)).toEqual({
						code: "const value = { at: '@home' };\n",
						counter: '2',
						emphasis: 'markdown',
						heading: `${title} doc`,
						paragraph: 'The answer is 5, and markdown works.'
					});
					await page.click('[data-counter]');
					await page.waitForFunction(
						() =>
							document
								.querySelector('[data-counter]')
								?.textContent?.trim() === '3',
						undefined,
						{ timeout: 10_000 }
					);
					expect(problems).toEqual([]);
				} finally {
					await session.close();
				}
			},
			60_000
		);

		test.each([...FRAMEWORKS])(
			'%s: an imported .mdx renders inside the page',
			async (framework) => {
				if (!app) throw new Error('app is not running');
				const html = await (
					await fetch(`${app.baseUrl}/${framework}-import`)
				).text();
				expect(html).toContain('<strong>message.mdx</strong>');

				const { problems, session } = await openWatched(
					`${app.baseUrl}/${framework}-import`
				);
				try {
					const { page } = session;
					await page.waitForTimeout(1500);
					expect(
						await page.evaluate(
							(name) =>
								document
									.querySelector(`[data-imported="${name}"]`)
									?.textContent?.trim() ?? null,
							framework
						)
					).toBe('Hello from message.mdx.');
					expect(problems).toEqual([]);
				} finally {
					await session.close();
				}
			},
			60_000
		);

		// Editing an `.mdx` file reaches the page open in the browser,
		// by a hot update or a reload: either way, without a restart.
		if (mode === 'dev')
			test.each([...FRAMEWORKS])(
				'%s: an edit to the .mdx page reaches the open page',
				async (framework) => {
					if (!app) throw new Error('app is not running');
					const file = `${framework}/routes/${framework}-doc.mdx`;
					const { problems, session } = await openWatched(
						`${app.baseUrl}/${framework}-doc`
					);
					try {
						const { page } = session;
						await page.waitForSelector('[data-counter]');
						await page.waitForTimeout(1500);
						const original = FILES[file] ?? '';
						await writeFile(
							join(app.root, file),
							original.replace(
								'and *markdown* works',
								'and *edits* arrive'
							)
						);
						await page.waitForFunction(
							() =>
								document.querySelector('h1 + p')
									?.textContent ===
								'The answer is 5, and edits arrive.',
							undefined,
							{ timeout: 30_000 }
						);
						// A React `.mdx` the server imported restarts it, and
						// the browser logs the HMR socket's reconnect attempts
						// while it is down, as it does for any restart.
						const reconnecting =
							/^WebSocket connection to '[^']*\/hmr' failed: .*503$/;
						expect(
							problems.filter(
								(problem) =>
									framework !== 'react' ||
									!reconnecting.test(problem)
							)
						).toEqual([]);
					} finally {
						await session.close();
					}
				},
				60_000
			);
	});
};

describe('absolute start', () => describeMode('start'));
describe('absolute dev', () => describeMode('dev'));
