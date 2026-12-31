import { registerDebugStub } from '../../../src/cli/debugStub';
import { describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	isRuntimeDependencyFile,
	rewriteRuntimeModuleSpecifiers,
	shouldEmbedCompiledAsset
} from '../../../src/cli/scripts/compile';

test('copied dependencies exclude declarations and retain runtime files', () => {
	for (const file of [
		'index.d.ts',
		'lib/index.d.cts.map',
		'index.d.mts',
		'tsconfig.tsbuildinfo'
	])
		expect(isRuntimeDependencyFile(file)).toBe(false);
	for (const file of [
		'index.ts',
		'lib/index.mjs.map',
		'native.node',
		'data.wasm',
		'package.json',
		'loader.cjs'
	])
		expect(isRuntimeDependencyFile(file)).toBe(true);
});

describe('compile asset embedding', () => {
	test('embeds public generated CSS assets', () => {
		expect(
			shouldEmbedCompiledAsset('assets/css/tailwind.generated.css')
		).toBe(true);
	});

	test('keeps captured pages and sidecars out of the public asset table', () => {
		expect(shouldEmbedCompiledAsset('_prerendered/index.html')).toBe(false);
		expect(shouldEmbedCompiledAsset('_prerendered\\page.guarded')).toBe(
			false
		);
		expect(shouldEmbedCompiledAsset('_prerendered/demo.holes')).toBe(false);
		expect(shouldEmbedCompiledAsset('_prerendered-logo.svg')).toBe(true);
	});

	test('skips internal .generated directories', () => {
		expect(
			shouldEmbedCompiledAsset('react/.generated/indexes/page.js')
		).toBe(false);
	});
});

test('keeps built-ins native when the extracted runtime includes a same-name package', () => {
	const dir = mkdtempSync(join(tmpdir(), 'absolute-builtins-'));
	try {
		for (const name of ['events', 'ordinary']) {
			const pkg = join(dir, 'node_modules', name);
			mkdirSync(pkg, { recursive: true });
			writeFileSync(
				join(pkg, 'package.json'),
				JSON.stringify({ main: 'index.js', name })
			);
			writeFileSync(join(pkg, 'index.js'), 'export default 1;');
		}
		const server = join(dir, 'server.js');
		const native =
			"require('events'); import('events'); import { once } from 'node:events';";
		writeFileSync(server, `${native} require('ordinary');`);
		rewriteRuntimeModuleSpecifiers(dir);
		expect(readFileSync(server, 'utf8')).toBe(
			`${native} require('./node_modules/ordinary/index.js');`
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test('debug stub leaves opaque package files intact', async () => {
	const root = mkdtempSync(join(tmpdir(), 'debug-assets-'));
	try {
		const entry = join(root, 'entry.ts');
		const files = [
			'debug/LICENSE',
			'debug/package.json',
			'debug/index.js',
			'debug-extra/index.js'
		];
		const imports = files.map((name, i) => {
			const path = join(root, 'node_modules', name);
			mkdirSync(join(path, '..'), { recursive: true });
			writeFileSync(path, JSON.stringify({ name: `opaque-${i}` }));

			return `import file${i} from "./node_modules/${name}" with { type: "file" }; console.log(file${i});`;
		});
		writeFileSync(
			entry,
			[
				...imports,
				'const debug = require("debug"); if (debug.default("test").enabled !== false) throw Error("bad debug stub");'
			].join('\n')
		);
		const result = await Bun.build({
			entrypoints: [entry],
			plugins: [{ name: 'debug', setup: registerDebugStub }],
			target: 'bun'
		});
		const assets = result.outputs.filter((item) => item.kind === 'asset');
		expect(
			(await Promise.all(assets.map(async (item) => item.text()))).sort()
		).toEqual(files.map((_, i) => JSON.stringify({ name: `opaque-${i}` })));
		const bundle = result.outputs.find(
			(item) => item.kind === 'entry-point'
		);
		if (!bundle) throw new Error('Missing bundle');
		const run = Bun.spawnSync(
			[process.execPath, '-e', await bundle.text()],
			{ cwd: root }
		);
		expect(run.exitCode).toBe(0);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
