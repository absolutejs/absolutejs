import { locationHeader } from './aotLocations';
import type { BunPlugin } from 'bun';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { COMPUTE_DIRECTORY } from '../core/computeFiles';

type MappedOutput = { code: string; map: string };
const isMappedOutput = (output: unknown): output is MappedOutput =>
	Boolean(
		output &&
			typeof output === 'object' &&
			'code' in output &&
			typeof output.code === 'string' &&
			'map' in output &&
			typeof output.map === 'string'
	);

const replaceOne = (
	source: string,
	expression: string,
	replacement: string
) => {
	const parts = source.split(expression);
	if (parts.length !== 2)
		throw new Error(
			'Unsupported Compute worker bundle for AOT. Use --jit.'
		);

	return parts.join(replacement);
};

export const computeVerifierPath = () => {
	const verifier = [
		resolve(import.meta.dir, '../core/computeFiles.ts'),
		resolve(import.meta.dir, '../core/computeFiles.js')
	].find((path) => existsSync(path));
	if (!verifier) throw new Error('Missing Compute file verifier');

	return verifier;
};

// AOT can discard the Bun CLI even without --trim. A standalone process
// worker re-enters the same executable and loads only a bundled worker.
// Its parent supplies the verified extraction root for native libraries.
export const computeWorkerEntry = (
	dist: string,
	files: Record<string, string>,
	server: string
) => {
	const workers = Object.keys(files)
		.filter((name) => name.endsWith('/thread.js'))
		.sort();
	if (!workers.length) return undefined;
	const cases = workers.map((name) => {
		const path = join(dist, COMPUTE_DIRECTORY, name);

		return `case ${JSON.stringify(name)}: await import(${JSON.stringify(path)}); break;`;
	});

	return `import {verifyComputeFiles} from ${JSON.stringify(computeVerifierPath())};
const worker = process.env.ABSOLUTE_COMPUTE_AOT_WORKER;
if (worker === undefined) {
	await import(${JSON.stringify(server)});
} else {
	delete process.env.ABSOLUTE_COMPUTE_AOT_WORKER;
	const root = process.env.ABSOLUTE_BUILD_DIR;
	if (!process.send || !root) throw Error("Missing Compute IPC channel or build directory");
	verifyComputeFiles(root, ${JSON.stringify(files)});
	switch (worker) {
		${cases.join('\n')}
		default: throw Error("Unknown compiled Compute worker");
	}
}`;
};

const bindProcessWorker = (
	contents: string,
	name: string,
	files: Record<string, string>
) => {
	const worker = name.replace(/index\.mjs$/, 'thread.js');
	if (!Object.hasOwn(files, worker))
		throw new Error('Missing compiled Compute worker');

	return replaceOne(
		contents,
		'BUN_BE_BUN: "1"',
		`ABSOLUTE_COMPUTE_AOT_WORKER: ${JSON.stringify(worker)}`
	);
};

// Bun gives AOT modules virtual paths. Resolve native libraries beside the
// verified extracted tasks and use static imports for the compiled code.
export const serverAotPlugin = (
	dist: string,
	files: Record<string, string>,
	serverFiles: string[],
	standaloneWorker = false
) => {
	const root = resolve(dist, COMPUTE_DIRECTORY);
	const tasks = Object.keys(files)
		.filter((name) => name.endsWith('.mjs') && !name.endsWith('/index.mjs'))
		.sort();
	const options = {
		define: {
			'import.meta.dir': '__runtimeDir',
			'import.meta.url': '__runtimeUrl'
		},
		loader: 'js',
		target: 'bun'
	} as const;
	const transpiler = new Bun.Transpiler(options);
	const mappingOptions = { ...options, sourcemap: 'external' } as const;
	const mapped = new Bun.Transpiler(mappingOptions);
	const plugin: BunPlugin = {
		name: 'absolute-server-aot',
		setup(build) {
			build.onLoad({ filter: /\.m?js$/ }, ({ path }) => {
				const name = relative(root, path).replaceAll('\\', '/');
				const compute = Object.hasOwn(files, name);
				if (!compute && !serverFiles.includes(path)) return undefined;
				const source = readFileSync(path, 'utf8');
				if (!compute && !source.includes('import.meta.'))
					return undefined;
				const header = `import {dirname as __dirnameOf,join as __join} from "node:path";
import {pathToFileURL as __fileUrl} from "node:url";
const __computeRoot=__join(process.env.ABSOLUTE_BUILD_DIR,${JSON.stringify(COMPUTE_DIRECTORY)});
const __runtimePath=__join(process.env.ABSOLUTE_BUILD_DIR,${JSON.stringify(relative(dist, path))});
const __runtimeDir=__dirnameOf(__runtimePath);
const __runtimeUrl=__fileUrl(__runtimePath).href;`;
				const output: unknown = (
					compute ? transpiler : mapped
				).transformSync(source);
				if (typeof output !== 'string' && !isMappedOutput(output))
					throw new Error('Unsupported Bun transpiler output');
				let contents =
					typeof output === 'string' ? output : output.code;
				const locations =
					typeof output === 'string'
						? ''
						: locationHeader(
								path,
								source,
								output.map,
								header.split('\n').length
							);
				if (compute && name.endsWith('/index.mjs')) {
					contents = replaceOne(
						contents,
						'new Worker(options.entry)',
						'new Worker(new URL("./thread.js",import.meta.url))'
					);
					if (standaloneWorker)
						contents = bindProcessWorker(contents, name, files);
				} else if (compute && name.endsWith('/thread.js')) {
					const cases = tasks.map((task) => {
						const local = relative(
							dirname(path),
							join(root, task)
						).replaceAll('\\', '/');

						const specifier = local.startsWith('.')
							? local
							: `./${local}`;

						return `case __fileUrl(__join(__computeRoot,${JSON.stringify(task)})).href: return import(${JSON.stringify(specifier)});`;
					});
					contents = `${replaceOne(
						contents,
						'import(url)',
						'__loadTask(url)'
					)}
 function __loadTask(url){switch(url){${cases.join('\n')}default:throw new Error('Unknown compiled Compute task');}}`;
				}

				return {
					contents: `${header}${locations}\n${contents}`,
					loader: 'js'
				};
			});
		}
	};

	return plugin;
};
