import { afterAll, describe, expect, test } from 'bun:test';
import type { Component } from 'svelte';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { linkAngular } from '../../../src/build/angularLinkerPlugin';
import {
	angularSvgModule,
	angularSvgSelector,
	parseSvg,
	reactSvgModule,
	svelteSvgSource,
	vueSvgModule
} from '../../../src/build/svgComponent';

const LOGO = `<?xml version="1.0" encoding="UTF-8"?>
<!-- exported -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" class="icon" stroke-width="2" style="color: red; --tone: 1">
	<title>Logo</title>
	<path d="M0 0h24v24H0z" fill-rule="evenodd"/>
	<use xlink:href="#a"/>
</svg>
`;

// Inside the repo, so the modules resolve react, vue and svelte.
const directory = resolve(
	import.meta.dir,
	'..',
	'..',
	'..',
	'.test-builds',
	`svg-component-${process.pid}`
);
await mkdir(directory, { recursive: true });

afterAll(async () => {
	await rm(directory, { force: true, recursive: true });
});

const loadModule = async (name: string, source: string) => {
	const path = join(directory, name);
	await writeFile(path, source);
	const module: unknown = await import(path);

	return typeof module === 'object' && module !== null
		? Reflect.get(module, 'default')
		: undefined;
};

describe('parseSvg', () => {
	test('reads the root attributes and contents, without the prolog or comments', () => {
		const svg = parseSvg(LOGO);
		expect(svg.attributes).toEqual({
			class: 'icon',
			'stroke-width': '2',
			style: 'color: red; --tone: 1',
			viewBox: '0 0 24 24',
			xmlns: 'http://www.w3.org/2000/svg',
			'xmlns:xlink': 'http://www.w3.org/1999/xlink'
		});
		expect(svg.inner).toStartWith('<title>Logo</title>');
		expect(svg.inner).toEndWith('<use xlink:href="#a"/>');
	});

	test('a self-closing svg has no contents', () => {
		expect(parseSvg('<svg viewBox="0 0 1 1"/>')).toEqual({
			attributes: { viewBox: '0 0 1 1' },
			inner: ''
		});
	});

	test('anything else is refused', () => {
		expect(() => parseSvg('<div></div>')).toThrow('not an SVG');
	});
});

describe('the React component', () => {
	test('renders the svg with React names, the caller’s props over the file’s, classes joined', async () => {
		const Logo = await loadModule(
			'logo-react.mjs',
			reactSvgModule(parseSvg(LOGO))
		);
		const { renderToStaticMarkup } = await import('react-dom/server');
		const { createElement } = await import('react');
		const html = renderToStaticMarkup(
			createElement(Logo, {
				'aria-label': 'Home',
				className: 'big',
				style: { width: 32 },
				width: 32
			})
		);
		expect(html).toStartWith('<svg');
		expect(html).toContain('viewBox="0 0 24 24"');
		expect(html).toContain('stroke-width="2"');
		expect(html).toContain('class="icon big"');
		expect(html).toContain('aria-label="Home"');
		expect(html).toContain('width="32"');
		expect(html).toContain('style="color:red;--tone:1;width:32px"');
		expect(html).toContain('<path d="M0 0h24v24H0z" fill-rule="evenodd"/>');
	});
});

describe('the Vue component', () => {
	test('renders the svg with the caller’s attributes, classes joined', async () => {
		const Logo = await loadModule(
			'logo-vue.mjs',
			vueSvgModule(parseSvg(LOGO))
		);
		const { createSSRApp, h } = await import('vue');
		const { renderToString } = await import('vue/server-renderer');
		const html = await renderToString(
			createSSRApp({ render: () => h(Logo, { class: 'big', width: 32 }) })
		);
		expect(html).toStartWith('<svg');
		expect(html).toContain('viewBox="0 0 24 24"');
		expect(html).toContain('class="icon big"');
		expect(html).toContain('width="32"');
		expect(html).toContain('<path d="M0 0h24v24H0z" fill-rule="evenodd"/>');
	});
});

describe('the Svelte component', () => {
	test('compiles, and renders the svg with the caller’s attributes, classes joined', async () => {
		const { compile } = await import('svelte/compiler');
		const { js } = compile(svelteSvgSource(parseSvg(LOGO)), {
			filename: 'logo.svg.svelte',
			generate: 'server'
		});
		const Logo = await loadModule('logo-svelte.mjs', js.code);
		const { render } = await import('svelte/server');
		const { body } = render(Logo as Component<Record<string, unknown>>, {
			props: { class: 'big', width: 32 }
		});
		expect(body).toContain('viewBox="0 0 24 24"');
		expect(body).toContain('class="icon big"');
		expect(body).toContain('width="32"');
		expect(body).toContain('<path d="M0 0h24v24H0z" fill-rule="evenodd"/>');
	});
});

describe('the Angular selector', () => {
	test('is the file’s name, kebab-cased, with -svg', () => {
		expect(angularSvgSelector('logo.svg')).toBe('logo-svg');
		expect(angularSvgSelector('ArrowRight.svg')).toBe('arrow-right-svg');
		expect(angularSvgSelector('icon_check 2.svg')).toBe('icon-check-2-svg');
	});
});

describe('the Angular component', () => {
	test('links, and renders as <logo-svg> holding the svg, with Angular syntax in its text left as text', async () => {
		await import('@angular/compiler');
		const source = angularSvgModule(
			parseSvg(
				'<svg viewBox="0 0 24 24" class="icon"><style>.a{fill:red}</style><path d="M0 0" class="a"/><text>@me {x}</text></svg>'
			),
			'logo.svg',
			'21.0.0'
		);
		const path = join(directory, 'logo-angular.mjs');
		const linked = await linkAngular(path, source, false);
		expect(linked).toContain('ɵɵdefineComponent');
		const Logo = await loadModule('logo-angular.mjs', linked ?? '');
		const { Component, provideZonelessChangeDetection } =
			await import('@angular/core');
		const { bootstrapApplication } =
			await import('@angular/platform-browser');
		const { provideServerRendering, renderApplication } =
			await import('@angular/platform-server');
		class Page {}
		Component({
			imports: [Logo],
			selector: 'app-root',
			template: '<logo-svg class="big" />'
		})(Page);
		const html = await renderApplication(
			(context) =>
				bootstrapApplication(
					Page,
					{
						providers: [
							provideServerRendering(),
							provideZonelessChangeDetection()
						]
					},
					context
				),
			{ document: '<html><body><app-root></app-root></body></html>' }
		);
		expect(html).toContain(
			'<logo-svg class="big"><svg viewBox="0 0 24 24" class="icon"><style>.a{fill:red}</style><path d="M0 0" class="a"></path><text>@me {x}</text></svg></logo-svg>'
		);
	});
});
