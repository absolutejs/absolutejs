import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { Elysia } from 'elysia';
import {
	attachFileGraph,
	fileGraphOf,
	fileRouteGraph
} from '../../../src/build/fileRouteGraph';
import {
	compilerRouteRegistry,
	registrySummary
} from '../../../src/cli/compilerRouteRegistry';
import { captureRegistrationGraph } from '../../../src/cli/elysiaGraph';
import { fileRoutes } from '../../../src/core/fileRoutes';
import type { FileRouteDefinition } from '../../../types/fileRoutes';

const source = 'react/routes/shop/[[id]].tsx';
const pages: FileRouteDefinition[] = ['/shop', '/shop/:id'].map((path) => ({
	framework: 'react',
	name: 'Shop',
	path,
	source,
	render: async () => new Response('shop')
}));
const files = fileRouteGraph(
	pages.map((page) => ({
		action: true,
		framework: page.framework,
		name: page.name,
		path: page.path,
		server: resolve('react/routes/shop/[[id]].server.ts'),
		source: resolve(page.source),
		typePath: '/shop/:id?'
	})),
	process.cwd(),
	resolve('src/routes.gen.ts')
);

test('the originating build carries its snapshot across bundles without public metadata', () => {
	const first = attachFileGraph({ manifest: {} }, files);
	expect(fileGraphOf(first)).toBe(files);
	expect(JSON.stringify(first)).toBe('{"manifest":{}}');
	expect(fileGraphOf(attachFileGraph({}))).toBeUndefined();
});

test('optional paths keep distinct registrations with a common source and type under a prefix', () => {
	const app = new Elysia({ prefix: '/admin' })
		.use(fileRoutes([...pages].reverse(), {}))
		.post('/shop/:id', () => 'explicit');
	const capture = captureRegistrationGraph(app);
	const registry = compilerRouteRegistry(files, capture);
	expect(registry.pages).toEqual([
		{ registrations: [1], status: 'matched' },
		{ registrations: [0], status: 'matched' }
	]);
	expect(registry.files?.pages.map((page) => page.typePath)).toEqual([
		'/shop/:id?',
		'/shop/:id?'
	]);
	expect(registry.actions).toEqual([
		{ registrations: [], status: 'missing' },
		{ registrations: [2], status: 'unverified' }
	]);
	expect(registry.unmatched).toEqual([]);
	expect(JSON.stringify(registrySummary(registry))).not.toContain('shop');
	expect(compilerRouteRegistry(files, capture)).toEqual(registry);
});

test('explicit overrides are never linked by path and duplicate destinations stay ambiguous', () => {
	const app = new Elysia()
		.get('/shop', () => 'explicit')
		.use(fileRoutes(pages, {}))
		.get('/shop/:id', () => 'override');
	const registry = compilerRouteRegistry(
		files,
		captureRegistrationGraph(app)
	);
	expect(registry.pages.map((item) => item.status)).toEqual([
		'missing',
		'ambiguous'
	]);
	expect(
		compilerRouteRegistry(undefined, registry.capture).unmatched
	).toEqual([1]);
});

test('unknown middleware stays opaque even when the file identity is known', () => {
	const result = compilerRouteRegistry(files, { kind: 'opaque' });
	expect(registrySummary(result).opaque).toBe(4);
	const capture = captureRegistrationGraph(
		new Elysia().use(fileRoutes(pages, {}))
	);
	if (capture.kind !== 'captured') throw Error('missing capture');
	const registrations = capture.registrations.map((row) => ({
		...row,
		inherited: 1
	}));
	const registry = compilerRouteRegistry(files, {
		...capture,
		blocks: [
			{ kind: 'opaque' },
			{ inner: 0, kind: 'combine', outer: null }
		],
		registrations
	});
	expect(registry.pages.map((item) => item.status)).toEqual([
		'matched',
		'matched'
	]);
	expect(registry.opaqueMiddleware).toEqual([0, 1]);
});
