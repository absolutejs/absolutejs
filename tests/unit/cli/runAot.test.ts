import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, type AotManifest } from '../../../src/cli/compileAot';
import { runAot, verifyAot } from '../../../src/cli/runAot';

test('run-aot requires a separate trust pin and an explicit runtime', async () => {
	await expect(runAot([])).rejects.toThrow('trusted digest');
	await expect(
		runAot(['--runtime', 'one', '--manifest', 'two', '--runtime', 'three'])
	).rejects.toThrow('trusted digest');
});

test.if(process.platform === 'linux')(
	'shared launch verifies only the pinned pair without a standalone executable',
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'absolute-launch-'));
		try {
			const program = join(root, 'site.aot');
			const manifest = `${program}.json`;
			const bytes = Buffer.alloc(1024 * 1024 + 17, 42);
			await writeFile(program, bytes);
			const metadata: Omit<AotManifest, 'standalone'> = {
				arch: process.arch,
				mode: 'aot',
				platform: process.platform,
				runtime: {
					modules: process.versions.modules,
					revision: Bun.revision,
					sha256: await digest(process.execPath),
					version: Bun.version
				},
				schemaVersion: 2,
				shared: { file: 'site.aot', sha256: await digest(program) }
			};
			const check = async (change: Record<string, unknown> = {}) => {
				await writeFile(
					manifest,
					JSON.stringify({ ...metadata, ...change })
				);

				return verifyAot(
					manifest,
					await digest(manifest),
					process.execPath
				);
			};
			expect((await check()).program).toBe(program);
			await expect(check({ schemaVersion: 1 })).rejects.toThrow(
				'Unsupported'
			);
			await expect(check({ platform: 'other' })).rejects.toThrow(
				'platform'
			);
			await expect(check({ arch: 'other' })).rejects.toThrow(
				'architecture'
			);
			await expect(
				check({ shared: { ...metadata.shared, file: '../site.aot' } })
			).rejects.toThrow('filename');
			for (const field of ['modules', 'revision', 'version']) {
				await expect(
					check({
						runtime: { ...metadata.runtime, [field]: 'wrong' }
					})
				).rejects.toThrow('ABI mismatch');
			}
			bytes[bytes.length - 1] = 0;
			await writeFile(program, bytes);
			await expect(check()).rejects.toThrow('program SHA-256 mismatch');
			await unlink(program);
			await expect(check()).rejects.toThrow('ENOENT');
			await symlink(manifest, program);
			await expect(check()).rejects.toThrow('invalid file');
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
	30000
);
