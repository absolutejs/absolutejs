import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SvgFramework } from '../../../src/build/svgComponent';
import {
	parseSvgComponentPath,
	type SvgComponentDirectories,
	svgComponentDeclarations,
	svgComponentFrameworkOf,
	svgComponentImportsIn,
	svgComponentModule,
	svgComponentPath
} from '../../../src/build/svgComponentModule';

const root = '/app';

describe('svgComponentFrameworkOf', () => {
	test("a component file's framework, by its extension", () => {
		expect(svgComponentFrameworkOf('/app/islands/Logo.svelte')).toBe(
			'svelte'
		);
		expect(svgComponentFrameworkOf('/app/islands/Logo.svelte.ts')).toBe(
			'svelte'
		);
		expect(svgComponentFrameworkOf('/app/islands/Logo.vue')).toBe('vue');
		expect(svgComponentFrameworkOf('/app/islands/Logo.tsx')).toBe('react');
	});

	test('a compiled file, by the generated folder it was written to', () => {
		expect(
			svgComponentFrameworkOf(
				'/app/.absolutejs/generated/vue/pages/About.js'
			)
		).toBe('vue');
		expect(
			svgComponentFrameworkOf(
				'/app/.absolutejs/generated/angular-islands/islands/Logo.js'
			)
		).toBe('angular');
		expect(
			svgComponentFrameworkOf(
				'/app/.absolutejs/islands/svelte/islands/Logo.svelte.server.js'
			)
		).toBe('svelte');
	});

	test('a .ts file, by the framework directory it is in, or none', () => {
		const directories: SvgComponentDirectories = {
			angular: `${root}/angular`,
			react: `${root}/react`
		};
		expect(
			svgComponentFrameworkOf(
				'/app/angular/pages/home.component.ts',
				directories
			)
		).toBe('angular');
		expect(
			svgComponentFrameworkOf('/app/react/icons.ts', directories)
		).toBe('react');
		// `angular-utils/` is not inside `angular/`.
		expect(
			svgComponentFrameworkOf('/app/angular-utils/x.ts', directories)
		).toBeUndefined();
		expect(svgComponentFrameworkOf('/app/server.ts')).toBeUndefined();
	});
});

describe('svgComponentPath', () => {
	test('names the SVG and the framework, and reads back', () => {
		const path = svgComponentPath('/app/assets/logo.svg', 'vue');
		expect(path).toBe('/app/assets/logo.svg?component=vue');
		expect(parseSvgComponentPath(path)).toEqual({
			framework: 'vue',
			svgPath: '/app/assets/logo.svg'
		});
		expect(parseSvgComponentPath('/app/assets/logo.svg')).toBeUndefined();
		expect(
			parseSvgComponentPath('/app/assets/logo.svg?component=ember')
		).toBeUndefined();
	});
});

describe('svgComponentImportsIn', () => {
	test('the file names of the ?component imports, and nothing plain', () => {
		expect(
			svgComponentImportsIn(`import Logo from '../assets/logo.svg?component';
import url from './logo.svg';
import Mark from "/abs/icons/mark.svg?component";
const lazy = import('./lazy.svg?component');`)
		).toEqual(['logo.svg', 'mark.svg', 'lazy.svg']);
	});
});

const declarationFor = (
	frameworks: SvgFramework[],
	target: Parameters<typeof svgComponentDeclarations>[1]
) =>
	svgComponentDeclarations(
		new Map([['brand-logo.svg', new Set(frameworks)]]),
		target
	);

describe('svgComponentDeclarations', () => {
	test("Angular's checker gets a component class with its selector", () => {
		const source = declarationFor(['angular', 'react'], 'angular');
		expect(source).toContain('declare module "*/brand-logo.svg?component"');
		expect(source).toContain('class SvgComponent');
		expect(source).toContain('"brand-logo-svg"');
	});

	test('the plain checker gets a type React renders and Angular imports', () => {
		expect(declarationFor(['angular', 'react'], 'plain')).toContain(
			"new (props: import('react').SVGProps<SVGSVGElement>) => import('react').Component"
		);
		expect(declarationFor(['angular'], 'plain')).toContain(
			'class SvgComponent'
		);
	});

	test("svelte-check and vue-check get their framework's component", () => {
		expect(declarationFor(['svelte', 'react'], 'svelte')).toContain(
			"import('svelte').Component<"
		);
		expect(declarationFor(['vue'], 'vue')).toContain(
			"const component: import('vue').FunctionalComponent<import('vue').SVGAttributes>;"
		);
		// vue-check's word on React and Angular files is dropped, so a file
		// they share with Vue is Vue's type there.
		expect(declarationFor(['vue', 'react'], 'vue')).toContain(
			"const component: import('vue').FunctionalComponent<import('vue').SVGAttributes>;"
		);
	});
});

describe('svgComponentModule', () => {
	const scratch = resolve(
		import.meta.dir,
		'..',
		'..',
		'..',
		'.test-builds',
		`svg-component-module-${process.pid}`
	);
	const svgPath = join(scratch, 'logo.svg');

	beforeAll(async () => {
		await mkdir(scratch, { recursive: true });
		await writeFile(
			svgPath,
			'<svg viewBox="0 0 10 10" class="brand"><rect width="10" height="10"/></svg>'
		);
	});

	afterAll(async () => {
		await rm(scratch, { force: true, recursive: true });
	});

	test('React and Vue get their component modules', async () => {
		expect(await svgComponentModule(svgPath, 'react', true)).toContain(
			"import { createElement } from 'react';"
		);
		expect(await svgComponentModule(svgPath, 'vue', false)).toContain(
			"import { h } from 'vue';"
		);
	});

	test("Svelte gets the server's compile or the browser's", async () => {
		const server = await svgComponentModule(svgPath, 'svelte', true);
		const browser = await svgComponentModule(svgPath, 'svelte', false);
		expect(server).toContain('svelte/internal/server');
		expect(browser).toContain('svelte/internal/client');
	});

	test('Angular gets the component, linked', async () => {
		const source = await svgComponentModule(svgPath, 'angular', true);
		expect(source).toContain('ɵɵdefineComponent');
		expect(source).toContain('logo-svg');
		expect(source).not.toContain('ɵɵngDeclareComponent');
	});
});
