import {
	COMPUTE_DIRECTORY,
	digest,
	nativeDirectory,
	nativeLibrary
} from '../core/computeFiles';
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	readFileSync,
	readdirSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { buildRustTask, rustTaskSource } from '@absolutejs/compute/build';
import { filename, hostTarget } from '@absolutejs/compute/native';
import type { BunPlugin } from 'bun';

const runtime = /[\\/]@absolutejs[\\/]compute[\\/]dist[\\/]index\.js$/;
const ID_LENGTH = 24;
const prefix = 'absolute-compute:';

type Libraries = Map<string, (cache: string) => Uint8Array>;

// A sibling directory opts one task into a private loader search path.
// Keep the directory name stable for import.meta.dir and $ORIGIN lookups.
const discoverTask = (
	path: string,
	id: string,
	libraries: Libraries,
	usesNative: boolean
) => {
	const folder = `${basename(path, extname(path))}.native`;
	const input = join(dirname(path), folder);
	const stat = lstatSync(input, { throwIfNoEntry: false });
	const rust = usesNative ? rustTaskSource(path) : undefined;
	if (!stat && !rust) return `${id}.mjs`;
	if ((stat && !stat.isDirectory()) || !nativeDirectory.test(folder))
		throw new Error(`Invalid Compute native directory: ${input}`);
	const children = stat ? readdirSync(input).sort() : [];
	if (!children.length && !rust)
		throw new Error(`Empty Compute native directory: ${input}`);
	for (const file of children) {
		const source = join(input, file);
		if (!nativeLibrary.test(file) || !lstatSync(source).isFile())
			throw new Error(`Invalid Compute native library: ${source}`);
		libraries.set(`${id}/${folder}/${file}`, () => readFileSync(source));
	}

	// Defer compilation until emit so Bun's plugin callbacks never spawn
	// compilers in parallel. A stale local build must never win over source.
	if (rust) {
		const target = hostTarget();
		libraries.set(
			`${id}/${folder}/${filename(target)}`,
			(cache) =>
				buildRustTask(
					rust,
					target,
					join(cache, digest(dirname(rust)).slice(0, ID_LENGTH))
				).bytes
		);
	}

	return `${id}/task.mjs`;
};

/** A task and the pool both use import.meta.url to locate worker code.
 * Keep those modules separate from the server and bundle each with its
 * dependencies. Run the second build after Bun exits the plugin callbacks. */
export const computeTasks = (outdir: string) => {
	const entries = new Map<string, string>();
	const libraries: Libraries = new Map();
	const scanners = new Map<string, Bun.Transpiler>();
	const plugin: BunPlugin = {
		name: 'absolute-compute',
		setup(build) {
			build.onResolve({ filter: /^absolute-compute:/ }, ({ path }) => ({
				external: true,
				path: `./${COMPUTE_DIRECTORY}/${path.slice(prefix.length)}`
			}));
			build.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
				const pool = runtime.test(path);
				if (!pool && path.includes('node_modules')) return undefined;
				const source = await Bun.file(path).text();
				if (
					!pool &&
					(!source.includes('@absolutejs/compute') ||
						!/\bexport\s+default\s+defineTask\b/.test(source))
				)
					return undefined;
				const loader = path.endsWith('ts') ? 'ts' : 'js';
				const scanner =
					scanners.get(loader) ?? new Bun.Transpiler({ loader });
				scanners.set(loader, scanner);
				const scan = scanner.scan(source);
				if (
					!pool &&
					(!scan.exports.includes('default') ||
						!scan.imports.some(
							(item) => item.path === '@absolutejs/compute'
						))
				)
					return undefined;
				const id = digest(relative(process.cwd(), path)).slice(
					0,
					ID_LENGTH
				);
				const name = pool
					? `${id}/index.mjs`
					: discoverTask(
							path,
							id,
							libraries,
							scan.imports.some(
								(item) =>
									item.path === '@absolutejs/compute/native'
							)
						);
				entries.set(name, path);
				if (pool)
					entries.set(
						`${id}/thread.js`,
						join(dirname(path), 'thread.js')
					);
				const specifier = JSON.stringify(prefix + name);

				return {
					contents: `export { ${scan.exports.join(',')} } from ${specifier};`,
					loader: 'js'
				};
			});
		}
	};
	const emit = async () => {
		const files: Record<string, string> = {};
		// Bundle one entry at a time so large task graphs cannot multiply
		// peak build memory. Keep the manifest independent of traversal order.
		const ordered = [...entries].sort(([left], [right]) =>
			left.localeCompare(right)
		);
		await ordered.reduce(async (previous, [name, source]) => {
			await previous;
			const result = await Bun.build({
				define: { 'process.env.NODE_ENV': '"production"' },
				entrypoints: [source],
				target: 'bun'
			});
			const [output] = result.outputs;
			if (!output || result.outputs.length !== 1)
				throw new Error(
					`Compute entry must bundle to a single JS file: ${source}`
				);
			const path = join(outdir, COMPUTE_DIRECTORY, name);
			mkdirSync(dirname(path), { recursive: true });
			const bytes = new Uint8Array(await output.arrayBuffer());
			writeFileSync(path, bytes);
			files[name] = digest(bytes);
		}, Promise.resolve());

		if (!libraries.size) return files;
		const cache = mkdtempSync(join(tmpdir(), 'absolute-compute-target-'));
		try {
			[...libraries]
				.sort(([left], [right]) => left.localeCompare(right))
				.forEach(([name, load]) => {
					const path = join(outdir, COMPUTE_DIRECTORY, name);
					mkdirSync(dirname(path), { recursive: true });
					const bytes = load(cache);
					writeFileSync(path, bytes);
					files[name] = digest(bytes);
				});
		} finally {
			rmSync(cache, { force: true, recursive: true });
		}

		return files;
	};

	return { emit, plugin };
};
