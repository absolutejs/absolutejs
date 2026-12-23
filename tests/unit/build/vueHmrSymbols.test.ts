import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emitTsHelpers } from '../../../src/build/emitTsHelpers';
import { preserveVueSymbols } from '../../../src/build/vueHmrSymbols';

test('only module symbol constants are shared in Vue dev helpers', () => {
	for (const input of [
		'const make = () => Symbol("key");',
		'export const key = Symbol.for("existing");',
		'export const key = Symbol(dynamic());',
		'export const label = `const key = Symbol("key")`;',
		'import {Symbol} from "./other"; export const key=Symbol();',
		'function Symbol(){} const key=Symbol();'
	])
		expect(preserveVueSymbols(input, 'a.ts')).toBe(input);
	const declaration = 'export const key=Symbol();';
	expect(preserveVueSymbols(declaration, 'a.ts')).not.toBe(
		preserveVueSymbols(declaration, 'b.ts')
	);
});

test('cached production and SSR helpers never acquire the development symbol registry', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'vue-symbols-'));
	try {
		const sourcePath = join(directory, 'injection.ts');
		const clientOutputPath = join(directory, 'client.js');
		const serverOutputPath = join(directory, 'server.js');
		await writeFile(
			sourcePath,
			'export const key: symbol = Symbol("store");'
		);
		for (const devVue of [false, true, false, true]) {
			await emitTsHelpers({
				files: [
					{ clientOutputPath, devVue, serverOutputPath, sourcePath }
				]
			});
			const client = await readFile(clientOutputPath, 'utf8');
			const server = await readFile(serverOutputPath, 'utf8');
			expect(server).not.toContain('absolute.vue.symbol');
			expect(client.includes('absolute.vue.symbol')).toBe(devVue);
			if (!devVue) expect(client).toBe(server);
		}
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});
