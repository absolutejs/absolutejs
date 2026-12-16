import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
	type FileRouteRoot,
	layoutScopeFor
} from '../../../src/build/fileRoutes';
import {
	addLayoutIslandPersist,
	layoutIslandPersistKey
} from '../../../src/build/layoutIslandPersist';

describe('layoutScopeFor', () => {
	const root: FileRouteRoot = {
		dir: join('/app', 'routes'),
		framework: 'react'
	};

	test('the root layout wraps /', () => {
		expect(layoutScopeFor(root, join(root.dir, 'layout.tsx'))).toBe('/');
	});

	test('a nested layout wraps its folder', () => {
		expect(
			layoutScopeFor(root, join(root.dir, 'blog', 'docs', 'layout.tsx'))
		).toBe('/blog/docs');
	});

	test('a (group) folder adds no segment', () => {
		expect(
			layoutScopeFor(root, join(root.dir, '(shop)', 'cart', 'layout.tsx'))
		).toBe('/cart');
		expect(
			layoutScopeFor(root, join(root.dir, '(marketing)', 'layout.tsx'))
		).toBe('/');
	});
});

describe('addLayoutIslandPersist', () => {
	test('keys a static island by scope, framework and component', () => {
		const out = addLayoutIslandPersist(
			'<nav><Island framework="react" component="Navbar" props={{}} /></nav>',
			'/',
			'jsx'
		);
		expect(out).toBe(
			'<nav><Island persist="layout:/:react:Navbar" framework="react" component="Navbar" props={{}} /></nav>'
		);
	});

	test('the key does not name the layout framework, so layouts in two frameworks share it', () => {
		const react = addLayoutIslandPersist(
			'<Island framework="react" component="Navbar" props={{}} />',
			'/',
			'jsx'
		);
		const svelte = addLayoutIslandPersist(
			'<Island framework="react" component="Navbar" props={{}} />',
			'/',
			'svelte'
		);
		const angular = addLayoutIslandPersist(
			`template: \`<absolute-island framework="react" component="Navbar"></absolute-island>\``,
			'/',
			'angular'
		);
		const key = layoutIslandPersistKey('/', 'react', 'Navbar');
		for (const out of [react, svelte, angular])
			expect(out).toContain(`persist="${key}"`);
	});

	test('a second island of one component gets its own key', () => {
		const out =
			addLayoutIslandPersist(
				'<Island framework="svelte" component="Ad" props={{}} /><Island framework="svelte" component="Ad" props={{}} />',
				'/blog',
				'svelte'
			) ?? '';
		expect(out).toContain('persist="layout:/blog:svelte:Ad"');
		expect(out).toContain('persist="layout:/blog:svelte:Ad#2"');
	});

	test('an island that says persist in any form is left as written', () => {
		for (const [source, syntax] of [
			[
				'<Island framework="react" component="A" persist="mine" props={{}} />',
				'jsx'
			],
			[
				'<Island framework="react" component="A" persist={false} props={{}} />',
				'jsx'
			],
			[
				'<Island framework="react" component="A" :persist="false" :props="{}" />',
				'vue'
			],
			[
				'<absolute-island framework="react" component="A" [persist]="false"></absolute-island>',
				'angular'
			]
		] as const)
			expect(addLayoutIslandPersist(source, '/', syntax)).toBeNull();
	});

	test('an island with a computed framework or component is not keyed', () => {
		expect(
			addLayoutIslandPersist(
				'<Island framework={fw} component="A" props={{}} />',
				'/',
				'jsx'
			)
		).toBeNull();
		expect(
			addLayoutIslandPersist(
				'<Island framework="vue" :component="name" :props="{}" />',
				'/',
				'vue'
			)
		).toBeNull();
	});

	test('a > inside an expression does not end the tag', () => {
		const out =
			addLayoutIslandPersist(
				'<Island props={{ big: n > 2 }} framework="react" component="A" />',
				'/',
				'jsx'
			) ?? '';
		expect(out).toContain('persist="layout:/:react:A"');
	});

	test('other tags are left alone', () => {
		expect(
			addLayoutIslandPersist(
				'<IslandList framework="react" component="A" />',
				'/',
				'jsx'
			)
		).toBeNull();
	});
});
