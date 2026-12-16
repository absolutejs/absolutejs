import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bunCheckSupported } from '../../../src/cli/scripts/bunCheck';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* `<Island>` is checked against the app's island registry in every
 * framework, once the registry declares itself (`IslandRegistration`): an
 * unknown island, a prop of the wrong type, an extra prop and a missing one
 * are type errors in a React, Svelte, Vue and Angular page, each reported by
 * its own checker. Vue and Angular page handlers need the page's type, as
 * Svelte's does.
 *
 * The package is copied into the fixture, as an install puts it, not
 * linked to this checkout: svelte-check under TypeScript 7 reads a linked
 * package's components through a second path and loses the registry. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(repoRoot, 'src', 'cli', 'index.ts');
const PLAIN = bunCheckSupported() ? 'bun check' : 'tsc';
const VUE = bunCheckSupported() ? 'vue-check' : 'vue-tsc';
const ANGULAR = bunCheckSupported() ? 'angular-check' : 'ngc';
let projectRoot = '';

const installNodeModules = async () => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	const ownPackage = join(target, '@absolutejs', 'absolute');
	await mkdir(ownPackage, { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter((name) => name !== '@absolutejs')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		cp(join(repoRoot, 'dist'), join(ownPackage, 'dist'), {
			recursive: true
		}),
		cp(join(repoRoot, 'package.json'), join(ownPackage, 'package.json'))
	]);
};

const write = async (path: string, contents: string) => {
	await mkdir(join(projectRoot, path, '..'), { recursive: true });
	await writeFile(join(projectRoot, path), contents);
};

type IslandUse = {
	angular: string;
	jsx: string;
	svelte: string;
	vue: string;
};

/* One `<Island>` per host page, written as each framework writes it. */
const writePages = async ({ angular, jsx, svelte, vue }: IslandUse) => {
	await write(
		'src/react/pages/Home.tsx',
		`import { Island } from '@absolutejs/absolute/react';\n\nexport const Home = () => <Island ${jsx} />;\n`
	);
	await write(
		'src/svelte/pages/Shop.svelte',
		`<script lang="ts">\n\timport Island from '@absolutejs/absolute/svelte/Island.svelte';\n</script>\n\n<Island ${svelte} />\n`
	);
	await write(
		'src/vue/pages/About.vue',
		`<script setup lang="ts">\nimport { Island } from '@absolutejs/absolute/vue';\n</script>\n\n<template>\n\t<Island ${vue} />\n</template>\n`
	);
	await write(
		'src/angular/pages/home.component.ts',
		`import { Component } from '@angular/core';\nimport { Island } from '@absolutejs/absolute/angular';\n\n@Component({\n\timports: [Island],\n\tselector: 'app-home',\n\tstandalone: true,\n\ttemplate: \`<absolute-island ${angular} />\`\n})\nexport class HomeComponent {}\n`
	);
};

const CORRECT: IslandUse = {
	angular: `component="Clock" framework="angular" [props]="{ zone: 'UTC' }"`,
	jsx: 'component="Counter" framework="react" props={{ start: 1 }}',
	svelte: `component="Badge" framework="svelte" props={{ label: 'new' }}`,
	vue: 'component="Rating" framework="vue" :props="{ stars: 3 }"'
};

const writeServer = (typed: boolean) =>
	write(
		'src/server.ts',
		`import type { NoRequestContext } from '@absolutejs/absolute/angular';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { handleVuePageRequest } from '@absolutejs/absolute/vue';
import type About from './vue/pages/About.vue';

export const about = () =>
	handleVuePageRequest${typed ? '<typeof About>' : ''}({ indexPath: '', pagePath: '' });

export const home = () =>
	handleAngularPageRequest${typed ? '<NoRequestContext>' : ''}({ indexPath: '', pagePath: '' });
`
	);

/* bun check decides its diagnostic shape from the environment (see
 * typecheck-all-frameworks); set it rather than inherit it. */
const AGENT_MARKERS = ['AGENT', 'AI_AGENT', 'CLAUDECODE', 'REPL_ID'];

const typecheck = async () => {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !AGENT_MARKERS.includes(name)
		)
	);
	const proc = Bun.spawn([process.execPath, CLI_PATH, 'typecheck'], {
		cwd: projectRoot,
		env: { ...env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);

	return { exitCode, output: `${stdout}\n${stderr}` };
};

/* Where each checker reports a page's island. */
const PAGE_OF_CHECKER = new Map([
	[ANGULAR, 'home.component.ts'],
	[PLAIN, 'src/react/pages/Home.tsx'],
	[VUE, 'src/vue/pages/About.vue'],
	['svelte-check', 'src/svelte/pages/Shop.svelte']
]);

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/* The output under each `[checker]` heading. */
const sections = (output: string) => {
	const plain = output.replace(ANSI, '');
	const found = new Map<string, string>();
	const headings = [...plain.matchAll(/^\[([^\]]+)\]$/gm)];
	headings.forEach((heading, index) => {
		const start = (heading.index ?? 0) + heading[0].length;
		const end = headings[index + 1]?.index ?? plain.length;
		found.set(heading[1] ?? '', plain.slice(start, end));
	});

	return found;
};

beforeAll(async () => {
	await ensureDistBuild();
	projectRoot = await mkdtemp(join(tmpdir(), 'absolute-typed-islands-'));
	await installNodeModules();
	await write(
		'tsconfig.json',
		JSON.stringify({
			compilerOptions: {
				experimentalDecorators: true,
				jsx: 'react-jsx',
				lib: ['DOM', 'DOM.Iterable', 'ESNext'],
				module: 'ESNext',
				moduleResolution: 'bundler',
				skipLibCheck: true,
				strict: true,
				target: 'ESNext',
				types: ['bun'],
				useDefineForClassFields: false
			},
			include: ['src']
		})
	);
	await write(
		'absolute.config.ts',
		"export default {\n\tangularDirectory: 'src/angular',\n\tislands: { registry: 'src/islands/registry.ts' },\n\treactDirectory: 'src/react',\n\tsvelteDirectory: 'src/svelte',\n\tvueDirectory: 'src/vue'\n};\n"
	);
	await write(
		'src/env.d.ts',
		"declare module '*.vue' {\n\timport type { DefineComponent } from 'vue';\n\n\tconst component: DefineComponent;\n\texport default component;\n}\n"
	);
	await write(
		'src/islands/Counter.tsx',
		'export const Counter = ({ start }: { start: number }) => <button type="button">{start}</button>;\n'
	);
	await write(
		'src/islands/Badge.svelte',
		'<script lang="ts">\n\tlet { label }: { label: string } = $props();\n</script>\n\n<span>{label}</span>\n'
	);
	await write(
		'src/islands/Rating.vue',
		'<script setup lang="ts">\ndefineProps<{ stars: number }>();\n</script>\n\n<template>\n\t<p>{{ stars }}</p>\n</template>\n'
	);
	await write(
		'src/islands/Clock.ts',
		"import { Component, input } from '@angular/core';\n\n@Component({ selector: 'island-clock', standalone: true, template: '<time>{{ zone() }}</time>' })\nexport class Clock {\n\tzone = input.required<string>();\n}\n"
	);
	await write(
		'src/islands/registry.ts',
		`import { defineIslandRegistry } from '@absolutejs/absolute/islands';
import Badge from './Badge.svelte';
import { Clock } from './Clock';
import { Counter } from './Counter';
import Rating from './Rating.vue';

export const islandRegistry = defineIslandRegistry({
	angular: { Clock },
	react: { Counter },
	svelte: { Badge },
	vue: { Rating }
});

declare module '@absolutejs/absolute/islands' {
	interface IslandRegistration {
		registry: typeof islandRegistry;
	}
}
`
	);
	await writeServer(true);
}, 300_000);

afterAll(async () => {
	if (projectRoot) await rm(projectRoot, { force: true, recursive: true });
});

describe('<Island> is checked against the declared registry', () => {
	test('correct islands in every framework pass', async () => {
		await writePages(CORRECT);
		const { exitCode, output } = await typecheck();

		expect(output).not.toMatch(/TS\d{4}/);
		expect(output).toContain('Typecheck passed');
		expect(exitCode).toBe(0);
	}, 300_000);

	test.each([
		[
			'an island that is not registered',
			{
				angular: 'component="Nope" framework="angular" [props]="{}"',
				jsx: 'component="Nope" framework="react" props={{}}',
				svelte: 'component="Nope" framework="svelte" props={{}}',
				vue: 'component="Nope" framework="vue" :props="{}"'
			},
			[PLAIN, VUE, 'svelte-check', ANGULAR]
		],
		[
			'a prop of the wrong type',
			{
				angular:
					'component="Clock" framework="angular" [props]="{ zone: 5 }"',
				jsx: `component="Counter" framework="react" props={{ start: 'one' }}`,
				svelte: 'component="Badge" framework="svelte" props={{ label: 5 }}',
				vue: `component="Rating" framework="vue" :props="{ stars: 'three' }"`
			},
			[PLAIN, VUE, 'svelte-check', ANGULAR]
		],
		[
			'a prop the island does not take',
			{
				angular: `component="Clock" framework="angular" [props]="{ zone: 'UTC', more: 1 }"`,
				jsx: 'component="Counter" framework="react" props={{ start: 1, more: 1 }}',
				svelte: `component="Badge" framework="svelte" props={{ label: 'new', more: 1 }}`,
				vue: 'component="Rating" framework="vue" :props="{ stars: 3, more: 1 }"'
			},
			[PLAIN, VUE, 'svelte-check', ANGULAR]
		],
		/* Angular's are all optional: an input's type does not say whether
		 * it is required (types/island.ts); Angular reports it at runtime. */
		[
			'a missing prop',
			{
				...CORRECT,
				jsx: 'component="Counter" framework="react" props={{}}',
				svelte: 'component="Badge" framework="svelte" props={{}}',
				vue: 'component="Rating" framework="vue" :props="{}"'
			},
			[PLAIN, VUE, 'svelte-check']
		]
	])(
		'%s is an error in each framework',
		async (_case, islands, failing) => {
			await writePages(islands);
			const { exitCode, output } = await typecheck();
			const reported = sections(output);

			expect(exitCode).not.toBe(0);
			expect([...reported.keys()].sort()).toEqual([...failing].sort());
			failing.forEach((checker) => {
				expect(reported.get(checker) ?? '').toContain(
					PAGE_OF_CHECKER.get(checker) ?? ''
				);
			});
		},
		300_000
	);

	test('Vue and Angular page handlers need the page type', async () => {
		await writePages(CORRECT);
		await writeServer(false);
		const { exitCode, output } = await typecheck();
		await writeServer(true);

		expect(exitCode).not.toBe(0);
		expect(output).toContain(
			'Give handleVuePageRequest the page: handleVuePageRequest<typeof Page>'
		);
		expect(output).toContain(
			"Give handleAngularPageRequest the page's request context type"
		);
	}, 300_000);
});
