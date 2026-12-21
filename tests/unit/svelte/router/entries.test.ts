import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

/* `@absolutejs/absolute/svelte/router` has two entries: index.ts for the
 * server and browser.ts for browser builds (the `browser` condition). An
 * export added to one and not the other is missing from every client
 * bundle, and the page fails to hydrate with a minified "is not a
 * function". */

const routerDir = resolve(
	import.meta.dir,
	'..',
	'..',
	'..',
	'..',
	'src',
	'svelte',
	'router'
);
const transpiler = new Bun.Transpiler({ loader: 'ts' });

const exportsOf = async (file: string) =>
	transpiler
		.scan(await Bun.file(join(routerDir, file)).text())
		.exports.sort();

describe('svelte router entries', () => {
	test('the browser entry exports what the server entry does', async () => {
		const [server, browser] = await Promise.all([
			exportsOf('index.ts'),
			exportsOf('browser.ts')
		]);

		expect(server.length).toBeGreaterThan(0);
		expect(browser).toEqual(server);
	});
});
