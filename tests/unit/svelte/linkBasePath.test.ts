import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import type { Component } from 'svelte';

/* The router's `page.svelte.ts` uses the `$state` rune, which Svelte's
 * `compileModule` rewrites in a real build and Bun's loader does not: the
 * same identity shim as the router's own tests (router/pushState.test.ts),
 * `$state.raw` included for the route-data store, set before the component's modules load. */
if (!Reflect.has(globalThis, '$state'))
	Reflect.set(
		globalThis,
		'$state',
		Object.assign(<T>(initial: T) => initial, {
			raw: <T>(initial: T) => initial
		})
	);

const LINK = resolve(import.meta.dir, '../../../src/svelte/router/Link.svelte');
// Inside the repo so the compiled module resolves `svelte` from node_modules.
const directory = mkdtempSync(
	join(resolve(import.meta.dir, '../../..'), '.svelte-link-base-')
);
afterAll(() => rmSync(directory, { force: true, recursive: true }));

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
});

const isComponent = (value: unknown): value is Component<{ to: string }> =>
	typeof value === 'function';

const compiledLink = async () => {
	const { js } = compile(readFileSync(LINK, 'utf8'), {
		filename: LINK,
		generate: 'server'
	});
	// The component's own imports are relative to its source directory.
	const code = js.code.replace(
		/from '(\.{1,2}\/[^']+)'/g,
		(_, specifier: string) =>
			`from ${JSON.stringify(resolve(dirname(LINK), specifier))}`
	);
	const file = join(directory, 'Link.js');
	writeFileSync(file, code);
	const { default: link } = await import(file);
	if (!isComponent(link)) throw new Error('Link.svelte did not compile');

	return link;
};

describe('Svelte <Link> under basePath', () => {
	test('sends the browser to the route under the prefix', async () => {
		process.env.ABSOLUTE_BASE_PATH = '/docs';
		const { body } = render(await compiledLink(), {
			props: { to: '/about' }
		});
		expect(body).toContain('href="/docs/about"');
	});
});
