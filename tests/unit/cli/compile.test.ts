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
