import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	BUFFER_GLOBAL_URL,
	provideBufferGlobalIn,
	referencesBufferGlobal,
	withBufferGlobal
} from '../../../src/build/bufferGlobal';

const bundle = async (source: string, minify: boolean) => {
	const directory = await mkdtemp(join(tmpdir(), 'buffer-bundle-'));
	try {
		await writeFile(join(directory, 'entry.js'), source);
		const result = await Bun.build({
			entrypoints: [join(directory, 'entry.js')],
			format: 'esm',
			minify,
			target: 'browser'
		});
		const [output] = result.outputs;
		if (output === undefined) throw new Error('nothing was built');

		return await output.text();
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
};

describe('referencesBufferGlobal', () => {
	test.each([
		['Buffer.from("hi")', true],
		['typeof Buffer !== "undefined"', true],
		['const pick = ok ? Buffer : Uint8Array;', true],
		['new ArrayBuffer(8)', false],
		['value.isBuffer(x)', false],
		['module.Buffer', false],
		['"a Buffer, or ArrayBuffer"', false],
		['// uses Buffer when present', false],
		['`a Buffer`', false],
		['({ Buffer: 1 })', false],
		['function Buffer(arg) {} Buffer.from = 1;', false],
		['import { Buffer } from "/vendor/buffer.js"; Buffer.from("x");', false]
	])('%s → %p', (source, expected) => {
		expect(referencesBufferGlobal(source)).toBe(expected);
	});

	test('a minified bundle that names the global needs it', async () => {
		expect(
			referencesBufferGlobal(
				await bundle(
					'export const a = Buffer.from("hi").toString("base64");',
					true
				)
			)
		).toBe(true);
	});

	test('a bundle that imports the polyfill does not, minified or not', async () => {
		const source =
			'import { Buffer } from "buffer"; export const c = Buffer.from("x");';
		expect(referencesBufferGlobal(await bundle(source, true))).toBe(false);
		expect(referencesBufferGlobal(await bundle(source, false))).toBe(false);
	});
});

describe('withBufferGlobal', () => {
	test('appends the import, keeping the first line as it was', () => {
		expect(withBufferGlobal('var a=Buffer.from("x");')).toBe(
			`var a=Buffer.from("x");\nimport "${BUFFER_GLOBAL_URL}";\n`
		);
	});

	test('puts it before a trailing source-map comment', () => {
		expect(
			withBufferGlobal('var a=Buffer;\n//# sourceMappingURL=a.js.map\n')
		).toBe(
			`var a=Buffer;\nimport "${BUFFER_GLOBAL_URL}";\n//# sourceMappingURL=a.js.map\n`
		);
	});
});

describe('provideBufferGlobalIn', () => {
	const directories: string[] = [];
	afterAll(async () => {
		await Promise.all(
			directories.map((directory) =>
				rm(directory, { force: true, recursive: true })
			)
		);
	});

	test('imports it where it is named, and writes a shim that sets the global', async () => {
		const buildPath = await mkdtemp(join(tmpdir(), 'buffer-provide-'));
		directories.push(buildPath);
		const vendor = join(buildPath, 'vendor');
		await Bun.write(join(vendor, 'uses.js'), 'export const a = Buffer;\n');
		await Bun.write(join(vendor, 'plain.js'), 'export const b = 1;\n');
		await provideBufferGlobalIn(vendor, buildPath, true);

		expect(await readFile(join(vendor, 'uses.js'), 'utf8')).toContain(
			`import "${BUFFER_GLOBAL_URL}";`
		);
		expect(await readFile(join(vendor, 'plain.js'), 'utf8')).toBe(
			'export const b = 1;\n'
		);
		const shim = await readFile(
			join(buildPath, BUFFER_GLOBAL_URL.slice(1)),
			'utf8'
		);
		const global: Record<string, unknown> = {};
		new Function('globalThis', shim.replace(/export\s*\{[^}]*\};?/g, ''))(
			global
		);
		expect(typeof global.Buffer).toBe('function');
	});

	test('writes no shim when nothing names it', async () => {
		const buildPath = await mkdtemp(join(tmpdir(), 'buffer-provide-'));
		directories.push(buildPath);
		const vendor = join(buildPath, 'vendor');
		await Bun.write(join(vendor, 'plain.js'), 'export const b = 1;\n');
		await provideBufferGlobalIn(vendor, buildPath, true);

		expect(
			await Bun.file(join(buildPath, BUFFER_GLOBAL_URL.slice(1))).exists()
		).toBe(false);
	});
});
