import { createBuildLimiter, settleBuildPasses } from './buildPerformance';
import { createHash } from 'node:crypto';
import {
	closeSync,
	openSync,
	readSync,
	statSync,
	createReadStream,
	createWriteStream
} from 'node:fs';
import { join, relative } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

/** Stream hashes with bounded memory; preserve every runtime path while sharing
 * identical embedded payloads. No extension-based removal of runtime files. */
export const planEmbeddedFiles = (root: string, files: string[]) => {
	const buffer = Buffer.allocUnsafe(64 * 1024);
	const byHash = new Map<string, number>();
	let totalBytes = 0;
	let uniqueBytes = 0;
	const entries = files.map((path, index) => {
		const { size } = statSync(path);
		totalBytes += size;
		const hash = createHash('sha256');
		const fileDescriptor = openSync(path, 'r');
		try {
			let count: number;
			while (
				(count = readSync(
					fileDescriptor,
					buffer,
					0,
					buffer.length,
					null
				)) > 0
			)
				hash.update(buffer.subarray(0, count));
		} finally {
			closeSync(fileDescriptor);
		}
		const key = hash.digest('hex');
		const prior = byHash.get(key);
		if (prior === undefined) {
			byHash.set(key, index);
			uniqueBytes += size;
		}

		return {
			index: prior ?? index,
			path,
			relativePath: relative(root, path).replace(/\\/g, '/'),
			size
		};
	});

	return {
		entries,
		summary: {
			duplicateBytes: totalBytes - uniqueBytes,
			fileCount: files.length,
			largestFiles: entries
				.toSorted((first, second) => second.size - first.size)
				.slice(0, 20)
				.map(({ relativePath, size }) => ({
					bytes: size,
					path: relativePath
				})),
			totalBytes,
			uniqueBytes,
			uniqueFiles: byHash.size
		}
	};
};

type EmbeddedPayload = { originalBytes: number; path: string };

/** Compress only private, large payloads. A group with any public alias stays
 * raw, since public assets are served directly from the embedded file. */
export const prepareEmbeddedPayloads = async (
	plan: ReturnType<typeof planEmbeddedFiles>,
	publicFiles: readonly string[],
	directory: string
) => {
	const publicPaths = new Set(publicFiles);
	const rawGroups = new Set(
		plan.entries
			.filter((entry) => publicPaths.has(entry.path))
			.map((entry) => entry.index)
	);
	const payloads = new Map<number, EmbeddedPayload>();
	let savedBytes = 0;
	let compressedFiles = 0;
	const limit = createBuildLimiter(1);
	await settleBuildPasses(
		plan.entries
			.filter((entry, index) => entry.index === index)
			.map((entry) =>
				limit(async () => {
					const payload = await prepareEmbeddedPayload(
						entry,
						rawGroups.has(entry.index),
						directory
					);
					payloads.set(entry.index, payload);
					if (!payload.originalBytes) return;
					savedBytes += entry.size - statSync(payload.path).size;
					compressedFiles++;
				})
			)
	);

	return { payloads, summary: { compressedFiles, savedBytes } };
};

const prepareEmbeddedPayload = async (
	entry: ReturnType<typeof planEmbeddedFiles>['entries'][number],
	publicAsset: boolean,
	directory: string
) => {
	const original: EmbeddedPayload = { originalBytes: 0, path: entry.path };
	if (publicAsset || entry.size < 1024 * 1024) return original;
	const compressedPath = join(directory, `${entry.index}.gz`);
	await pipeline(
		createReadStream(entry.path),
		createGzip({ level: 1 }),
		createWriteStream(compressedPath)
	);
	if (statSync(compressedPath).size >= entry.size * 0.9) {
		await rm(compressedPath, { force: true });

		return original;
	}

	return { originalBytes: entry.size, path: compressedPath };
};

export const withEmbeddedPayloadDirectory = async <T>(
	run: (directory: string) => Promise<T>
) => {
	const directory = await mkdtemp(join(tmpdir(), 'absolute-embedded-'));
	try {
		return await run(directory);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
};
