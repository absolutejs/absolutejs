import { createBuildLimiter, settleBuildPasses } from './buildPerformance';
import { createHash } from 'node:crypto';
import {
	closeSync,
	openSync,
	readSync,
	statSync,
	createReadStream,
	createWriteStream,
	fstatSync,
	writeFileSync
} from 'node:fs';
import { join, relative } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { createGzip, gzipSync } from 'node:zlib';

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

const BLOCK_BYTES = 1_048_576;
type PlannedFile = ReturnType<typeof planEmbeddedFiles>['entries'][number];
type DependencyBlock = EmbeddedPayload & {
	members: [string, number][];
};

// One import per block instead of one per small dependency. The byte ranges
// come from the build, never from filenames or metadata in compressed data.
// Keep aliases on the existing deduplicated path, including public aliases.
const packDependencies = (
	entries: PlannedFile[],
	publicPaths: Set<string>,
	directory: string
) => {
	const shared = new Set(
		entries
			.filter((entry, index) => entry.index !== index)
			.map((entry) => entry.index)
	);
	const blocks: DependencyBlock[] = [];
	const packed = new Set<number>();
	const buffer = Buffer.allocUnsafe(BLOCK_BYTES);
	let used = 0;
	let pending: PlannedFile[] = [];
	let savedBytes = 0;
	const flush = () => {
		if (pending.length < 2) return;
		const compressed = gzipSync(buffer.subarray(0, used), { level: 1 });
		if (compressed.length >= used) return;
		const path = join(directory, `dependencies-${blocks.length}.gz`);
		writeFileSync(path, compressed);
		const members = pending.map<[string, number]>((entry) => [
			entry.relativePath,
			entry.size
		]);
		blocks.push({ members, originalBytes: used, path });
		savedBytes += used - compressed.length;
		for (const entry of pending) packed.add(entry.index);
	};
	const fillBlock = (descriptor: number, entry: PlannedFile) => {
		let offset = 0;
		while (offset < entry.size) {
			const count = readSync(
				descriptor,
				buffer,
				used + offset,
				entry.size - offset,
				null
			);
			if (!count) break;
			offset += count;
		}
		if (offset !== entry.size || fstatSync(descriptor).size !== entry.size)
			throw new Error(
				`Dependency changed during compilation: ${entry.relativePath}`
			);
	};
	const append = (entry: PlannedFile) => {
		if (used + entry.size > BLOCK_BYTES) {
			flush();
			pending = [];
			used = 0;
		}
		// Fill the reusable block directly instead of allocating a Buffer
		// per dependency. A short read must never expose unused bytes.
		const descriptor = openSync(entry.path, 'r');
		try {
			fillBlock(descriptor, entry);
		} finally {
			closeSync(descriptor);
		}
		used += entry.size;
		pending.push(entry);
	};
	for (const entry of entries) {
		if (
			!entry.relativePath.startsWith('node_modules/') ||
			entry.size >= BLOCK_BYTES ||
			entry.size === 0 ||
			shared.has(entry.index) ||
			publicPaths.has(entry.path)
		)
			continue;
		append(entry);
	}
	flush();

	return { blocks, packed, savedBytes };
};

/** Compress large private files and optionally group small JIT dependencies.
 * A group with any public alias stays raw because the server answers from
 * the embedded file directly. */
export const prepareEmbeddedPayloads = async (
	plan: ReturnType<typeof planEmbeddedFiles>,
	publicFiles: readonly string[],
	directory: string,
	groupDependencies = false
) => {
	const publicPaths = new Set(publicFiles);
	const groups = groupDependencies
		? packDependencies(plan.entries, publicPaths, directory)
		: { blocks: [], packed: new Set<number>(), savedBytes: 0 };
	const rawGroups = new Set(
		plan.entries
			.filter((entry) => publicPaths.has(entry.path))
			.map((entry) => entry.index)
	);
	const payloads = new Map<number, EmbeddedPayload>();
	let { savedBytes } = groups;
	let compressedFiles = groups.packed.size;
	const limit = createBuildLimiter(1);
	await settleBuildPasses(
		plan.entries
			.filter(
				(entry, index) =>
					entry.index === index && !groups.packed.has(index)
			)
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

	return {
		blocks: groups.blocks,
		packed: groups.packed,
		payloads,
		summary: { compressedFiles, savedBytes }
	};
};

const prepareEmbeddedPayload = async (
	entry: ReturnType<typeof planEmbeddedFiles>['entries'][number],
	publicAsset: boolean,
	directory: string
) => {
	const original: EmbeddedPayload = { originalBytes: 0, path: entry.path };
	if (publicAsset || entry.size < BLOCK_BYTES) return original;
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
