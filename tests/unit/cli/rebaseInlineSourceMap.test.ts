import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rebaseInlineSourceMap } from '../../../src/cli/scripts/compile';

test('chunked rebasing preserves the complete map and targets only its trailing comment', async () => {
	const root = await mkdtemp(join(tmpdir(), 'rebase-inline-'));
	try {
		for (const padding of [0, 1, 2]) {
			const path = join(root, 'server.js');
			const map: Record<string, unknown> = {
				mappings: 'AAAA',
				names: ['name'],
				sourceRoot: '../source',
				sources: ['a.ts', 'https://example.invalid/b.ts'],
				sourcesContent: [
					'é🙂'.repeat(200000) + 'x'.repeat(padding),
					null
				],
				version: 3
			};
			const encoded = Buffer.from(JSON.stringify(map)).toString('base64');
			const prefix = `const sameText = ${JSON.stringify(
				encoded
			)};\n//# sourceMappingURL=data:application/json;base64,`;
			await writeFile(path, `${prefix + encoded}\n`);
			rebaseInlineSourceMap(path);
			const expected: Record<string, unknown> = {
				mappings: map.mappings,
				names: map.names,
				sources: [
					resolve(root, '../source/a.ts'),
					'https://example.invalid/b.ts'
				],
				sourcesContent: map.sourcesContent,
				version: 3
			};
			expect(await readFile(path, 'utf8')).toBe(
				`${
					prefix +
					Buffer.from(JSON.stringify(expected)).toString('base64')
				}\n`
			);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
