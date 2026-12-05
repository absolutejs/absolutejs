import { existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	planEmbeddedFiles,
	prepareEmbeddedPayloads,
	withEmbeddedPayloadDirectory
} from '../../../src/build/embeddedFilePlan';

test('identical bytes share storage without losing runtime paths or distinct content', async () => {
	const root = await mkdtemp(join(tmpdir(), 'embedded-plan-'));
	try {
		const files = ['one.js', 'two.js', 'different.js', 'empty.txt'].map(
			(name) => join(root, name)
		);
		await Promise.all(
			files.map((path, index) =>
				writeFile(path, ['same', 'same', 'diff', ''][index] ?? '')
			)
		);
		const { entries, summary } = planEmbeddedFiles(root, files);
		expect(entries.map((entry) => entry.index)).toEqual([0, 0, 2, 3]);
		expect(entries.map((entry) => entry.relativePath)).toEqual([
			'one.js',
			'two.js',
			'different.js',
			'empty.txt'
		]);
		expect(summary).toMatchObject({
			duplicateBytes: 4,
			fileCount: 4,
			totalBytes: 12,
			uniqueBytes: 8,
			uniqueFiles: 3
		});
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('private payloads round-trip exactly; public aliases remain raw; staging is cleaned on failure', async () => {
	const root = await mkdtemp(join(tmpdir(), 'embedded-gzip-'));
	let staging = '';
	try {
		const privatePath = join(root, 'server.js');
		const publicPath = join(root, 'public.js');
		const aliasPath = join(root, 'private-alias.js');
		const privateContent = Buffer.from(
			'private source maps and code\n'.repeat(100000)
		);
		const publicContent = Buffer.from(
			'public identity response\n'.repeat(100000)
		);
		await writeFile(privatePath, privateContent);
		await writeFile(publicPath, publicContent);
		await writeFile(aliasPath, publicContent);
		await withEmbeddedPayloadDirectory(async (directory) => {
			staging = directory;
			const result = await prepareEmbeddedPayloads(
				planEmbeddedFiles(root, [privatePath, aliasPath, publicPath]),
				[publicPath],
				directory
			);
			const compressed = result.payloads.get(0);
			if (!compressed) throw new Error('Missing compressed fixture');
			expect(compressed.originalBytes).toBe(privateContent.length);
			expect(gunzipSync(await readFile(compressed.path))).toEqual(
				privateContent
			);
			expect(result.payloads.get(1)?.originalBytes).toBe(0);
			expect(result.summary.compressedFiles).toBe(1);
			expect(await readFile(privatePath)).toEqual(privateContent);
		});
		expect(existsSync(staging)).toBe(false);
		const missingPath = join(root, 'missing.js');
		await writeFile(missingPath, privateContent);
		const failingPlan = planEmbeddedFiles(root, [missingPath, privatePath]);
		await rm(missingPath);
		await expect(
			withEmbeddedPayloadDirectory(async (directory) => {
				staging = directory;
				await prepareEmbeddedPayloads(failingPlan, [], directory);
			})
		).rejects.toThrow();
		expect(existsSync(staging)).toBe(false);
		await expect(
			withEmbeddedPayloadDirectory(async (directory) => {
				staging = directory;
				throw new Error('compile failure');
			})
		).rejects.toThrow('compile failure');
		expect(existsSync(staging)).toBe(false);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
