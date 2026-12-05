import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

type CompressedPair = { brotli: Buffer; gzipped: Buffer };

/** Content and encoder identity, never the asset's filename or mtime. */
export const compressionCacheKey = (content: Buffer, settings: string) =>
	createHash('sha256')
		.update(
			JSON.stringify([
				1,
				process.versions.bun,
				process.versions.zlib,
				process.versions.brotli,
				settings
			])
		)
		.update(content)
		.digest('hex');

export const readCompressionCache = async (
	directory: string,
	key: string,
	content: Buffer
) => {
	try {
		const entry: unknown = JSON.parse(
			await readFile(join(directory, `${key}.json`), 'utf8')
		);
		if (
			!entry ||
			typeof entry !== 'object' ||
			!('brotli' in entry) ||
			!('gzipped' in entry) ||
			typeof entry.brotli !== 'string' ||
			typeof entry.gzipped !== 'string'
		)
			return null;
		const brotli = Buffer.from(entry.brotli, 'base64');
		const gzipped = Buffer.from(entry.gzipped, 'base64');
		// Bounded decoding also detects swapped entries and malformed cache data.
		// A checksum of the compressed bytes alone would not bind them to input.
		const options: { maxOutputLength: number } = {
			maxOutputLength: content.length
		};
		if (!brotliDecompressSync(brotli, options).equals(content)) return null;
		if (!gunzipSync(gzipped, options).equals(content)) return null;

		return { brotli, gzipped };
	} catch {
		return null;
	}
};

export const writeCompressionCache = async (
	directory: string,
	key: string,
	pair: CompressedPair
) => {
	const target = join(directory, `${key}.json`);
	const temporary = `${target}.${crypto.randomUUID()}.tmp`;
	try {
		await mkdir(directory, { recursive: true });
		await writeFile(
			temporary,
			JSON.stringify({
				brotli: pair.brotli.toString('base64'),
				gzipped: pair.gzipped.toString('base64')
			})
		);
		await rename(temporary, target);

		return true;
	} catch {
		return false;
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
};
