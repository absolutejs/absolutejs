import { COMPUTE_DIRECTORY, digest } from '../core/computeFiles';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { BunPlugin } from 'bun';

const runtime = /[\\/]@absolutejs[\\/]compute[\\/]dist[\\/]index\.js$/;
const ID_LENGTH = 24;
const prefix = 'absolute-compute:';

/** A task and the pool both use import.meta.url to locate worker code.
 * Keep those modules separate from the server and bundle each with its
 * dependencies. Run the second build after Bun exits the plugin callbacks. */
export const computeTasks = (outdir: string) => {
	const entries = new Map<string, string>();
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
				const name = pool ? `${id}/index.mjs` : `${id}.mjs`;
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

		return files;
	};

	return { emit, plugin };
};
