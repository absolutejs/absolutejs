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
import { bunCheckSupported } from '../../../src/cli/scripts/bunCheck';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* `import Logo from './logo.svg?component'` is typed for the framework of
 * the file importing it: a React component taking SVG props, a Svelte one,
 * a Vue functional component, and for Angular a standalone component whose
 * metadata (its `<logo-svg>` selector) the Angular checker reads. One
 * file imported from all four passes every checker; a wrong use in each
 * framework is reported by that framework's checker, the shared file's
 * props in a Vue template included. An `.mdx` file imported from each
 * framework is typed the same way (Angular's as `<message-mdx>`), with its
 * `frontmatter`. The fixture lives in the OS temp directory. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(repoRoot, 'src', 'cli', 'index.ts');
const PLAIN = bunCheckSupported() ? 'bun check' : 'tsc';
const VUE = bunCheckSupported() ? 'vue-check' : 'vue-tsc';
const ANGULAR = bunCheckSupported() ? 'angular-check' : 'ngc';
let projectRoot = '';

const linkNodeModules = async () => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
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
		symlink(repoRoot, join(target, '@absolutejs', 'absolute'))
	]);
};

const write = (path: string, contents: string) =>
	writeFile(join(projectRoot, path), contents);

/* One wrong use per framework when `broken`, none otherwise. */
const writeSources = async (broken: boolean) => {
	await write(
		'src/react/pages/Home.tsx',
		`import Logo from '../../assets/logo.svg?component';\nimport Message, { frontmatter } from '../../content/message.mdx';\n\nexport const Home = () => <><Logo className="logo" viewBox=${broken ? '{10}' : '"0 0 10 10"'} /><Message /><p>{String(frontmatter.title)}</p></>;\n`
	);
	await write(
		'src/svelte/pages/Pricing.svelte',
		`<script lang="ts">\n\timport Logo from '../../assets/logo.svg?component';\n\timport Message from '../../content/message.mdx';\n</script>\n\n<Logo class="logo" viewBox={${broken ? '10' : "'0 0 10 10'"}} />\n<Message />\n`
	);
	await write(
		'src/vue/pages/About.vue',
		`<script setup lang="ts">\nimport Logo from '../../assets/logo.svg?component';\nimport Mark from '../../assets/mark.svg?component';\nimport Message from '../../content/message.mdx';\n</script>\n\n<template>\n\t<Logo class="logo" :viewBox="${broken ? '10' : "'0 0 10 10'"}" />\n\t<Mark class="mark" />\n\t<Message />\n</template>\n`
	);
	await write(
		'src/angular/pages/home.component.ts',
		`import { Component } from '@angular/core';\nimport Logo from '../../assets/logo.svg?component';\nimport Message from '../../content/message.mdx';\n\n@Component({\n\timports: [Logo, Message],\n\tselector: 'app-home',\n\tstandalone: true,\n\ttemplate: '<logo-svg${broken ? ' [size]="3"' : ''}></logo-svg><message-mdx${broken ? ' [tone]="3"' : ''}></message-mdx>'\n})\nexport class HomeComponent {}\n`
	);
};

/* bun check prints a diagnostic in a different shape when it finds itself
 * under a coding agent, and it decides that from the environment. So the
 * environment is set here rather than inherited: inherited, this file
 * passed for a person and failed for an agent running the same commit. */
const AGENT_MARKERS = ['AGENT', 'AI_AGENT', 'CLAUDECODE', 'REPL_ID'];

const checkerEnvironment = (underAgent: boolean) => {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !AGENT_MARKERS.includes(name)
		)
	);

	return {
		...inherited,
		...(underAgent ? { CLAUDECODE: '1' } : {}),
		FORCE_COLOR: '0',
		TELEMETRY_OFF: '1'
	};
};

const typecheck = async (underAgent = false) => {
	const proc = Bun.spawn([process.execPath, CLI_PATH, 'typecheck'], {
		cwd: projectRoot,
		env: checkerEnvironment(underAgent),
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
	projectRoot = await mkdtemp(join(tmpdir(), 'absolute-typecheck-svg-'));
	await Promise.all(
		['react', 'svelte', 'vue', 'angular'].map((framework) =>
			mkdir(join(projectRoot, 'src', framework, 'pages'), {
				recursive: true
			})
		)
	);
	await linkNodeModules();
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
		"export default {\n\tangularDirectory: 'src/angular',\n\treactDirectory: 'src/react',\n\tsvelteDirectory: 'src/svelte',\n\tvueDirectory: 'src/vue'\n};\n"
	);
	await mkdir(join(projectRoot, 'assets'), { recursive: true });
	await write(
		'assets/logo.svg',
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n'
	);
	await mkdir(join(projectRoot, 'content'), { recursive: true });
	await write('content/message.mdx', '---\ntitle: Hi\n---\n\n# Hello\n');
	await write(
		'assets/mark.svg',
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="5"/></svg>\n'
	);
	await write(
		'src/env.d.ts',
		"declare module '*.vue' {\n\timport type { DefineComponent } from 'vue';\n\n\tconst component: DefineComponent;\n\texport default component;\n}\n"
	);
}, 300_000);

afterAll(async () => {
	if (projectRoot) await rm(projectRoot, { force: true, recursive: true });
});

describe('absolute typecheck: an SVG imported as a component', () => {
	test('used correctly in each framework, it passes every checker', async () => {
		await writeSources(false);
		const { exitCode, output } = await typecheck();

		expect(output).not.toMatch(/TS\d{4}|NG\d{4}/);
		expect(output).toContain('Typecheck passed');
		expect(exitCode).toBe(0);
	}, 300_000);

	test('a wrong use in each framework is reported by its own checker', async () => {
		await writeSources(true);
		const { exitCode, output } = await typecheck();
		const reported = sections(output);

		expect(exitCode).not.toBe(0);
		expect(reported.get(PLAIN) ?? '').toContain('src/react/pages/Home.tsx');
		expect(reported.get('svelte-check') ?? '').toContain(
			'src/svelte/pages/Pricing.svelte'
		);
		expect(reported.get(VUE) ?? '').toContain('src/vue/pages/About.vue');
		// Angular knows `<logo-svg>` is the component, and that it has no
		// `size` input.
		const angular = reported.get(ANGULAR) ?? '';
		expect(angular).toContain('home.component.ts');
		expect(angular).toContain("'size'");
		// An imported `.mdx` is a component with no inputs to Angular.
		expect(angular).toContain("'tone'");
		expect(angular).not.toContain("'logo-svg' is not a known element");
	}, 300_000);
});
