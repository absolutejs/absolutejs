import { afterEach, expect, test } from 'bun:test';
import {
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	rm,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync, gunzipSync } from 'node:zlib';
import {
	compressionCacheKey,
	readCompressionCache,
	writeCompressionCache
} from '../../../src/build/compressionCache';
import { writePrecompressedAssets } from '../../../src/core/precompressed';

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { force: true, recursive: true });
});
const fixture = async () => {
	const root = await mkdtemp(join(tmpdir(), 'compression-cache-'));
	roots.push(root);
	const build = join(root, 'build'),
		cache = join(root, 'cache');
	await mkdir(build);

	return { build, cache };
};
const content = Buffer.from('unchanged public asset '.repeat(1000));

test('cache binds input, settings and decoded outputs; corruption safely misses', async () => {
	const { cache } = await fixture();
	const key = compressionCacheKey(content, 'quality9');
	expect(key).not.toBe(compressionCacheKey(content, 'quality8'));
	expect(key).not.toBe(
		compressionCacheKey(Buffer.from('different'), 'quality9')
	);
	const pair: Parameters<typeof writeCompressionCache>[2] = {
		brotli: brotliCompressSync(content),
		gzipped: gzipSync(content)
	};
	expect(await writeCompressionCache(cache, key, pair)).toBe(true);
	const restored = await readCompressionCache(cache, key, content);
	expect(restored?.brotli.equals(pair.brotli)).toBe(true);
	expect(restored?.gzipped.equals(pair.gzipped)).toBe(true);
	await writeFile(join(cache, `${key}.json`), '{bad');
	expect(await readCompressionCache(cache, key, content)).toBeNull();
	await writeCompressionCache(cache, key, {
		brotli: brotliCompressSync(Buffer.alloc(content.length * 2)),
		gzipped: pair.gzipped
	});
	expect(await readCompressionCache(cache, key, content)).toBeNull();
	await writeCompressionCache(cache, key, {
		brotli: pair.brotli,
		gzipped: gzipSync(Buffer.alloc(content.length))
	});
	expect(await readCompressionCache(cache, key, content)).toBeNull();
});

test('warm builds restore copies, edits miss, shrinking removes stale copies', async () => {
	const { build, cache } = await fixture();
	const path = join(build, 'asset.js');
	await writeFile(path, content);
	let hits = 0;
	const options: Parameters<typeof writePrecompressedAssets>[1] = {
		cacheDirectory: cache,
		onProgress: (p: { cacheHits: number }) => {
			hits = p.cacheHits;
		}
	};
	await writePrecompressedAssets(build, options);
	expect(hits).toBe(0);
	await rm(`${path}.gz`);
	await rm(`${path}.br`);
	await writePrecompressedAssets(build, options);
	expect(hits).toBe(1);
	expect(gunzipSync(await readFile(`${path}.gz`))).toEqual(content);
	await writeFile(path, Buffer.concat([content, Buffer.from('edit')]));
	await writePrecompressedAssets(build, options);
	expect(hits).toBe(0);
	expect(gunzipSync(await readFile(`${path}.gz`))).toEqual(
		await readFile(path)
	);
	await writeFile(path, 'tiny');
	await writePrecompressedAssets(build, options);
	expect(await Bun.file(`${path}.gz`).exists()).toBe(false);
	expect(await Bun.file(`${path}.br`).exists()).toBe(false);
	expect((await readdir(cache)).every((file) => file.endsWith('.json'))).toBe(
		true
	);
});

test('unwritable cache is nonfatal and cache cannot live inside served output', async () => {
	const { build, cache } = await fixture();
	await writeFile(join(build, 'asset.js'), content);
	await writeFile(cache, 'not a directory');
	let failures = 0;
	expect(
		await writePrecompressedAssets(build, {
			cacheDirectory: cache,
			onProgress: (p) => {
				failures = p.cacheWriteFailures;
			}
		})
	).toBe(1);
	expect(failures).toBe(1);
	await expect(
		writePrecompressedAssets(build, {
			cacheDirectory: join(build, 'cache')
		})
	).rejects.toThrow('outside');
});
