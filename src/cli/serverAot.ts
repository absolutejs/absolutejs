import type { BunPlugin } from 'bun';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { COMPUTE_DIRECTORY } from '../core/computeFiles';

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

// Bun gives AOT modules virtual paths. Process workers still use the
// verified extracted tree, and native libraries must remain beside their
// dependents. Thread workers need statically discoverable module imports.
export const serverAotPlugin = (
	dist: string,
	files: Record<string, string>,
	serverFiles: string[]
) => {
	const root = resolve(dist, COMPUTE_DIRECTORY);
	const tasks = Object.keys(files)
		.filter((name) => name.endsWith('.mjs') && !name.endsWith('/index.mjs'))
		.sort();
	const transpiler = new Bun.Transpiler({
		define: {
			'import.meta.dir': '__runtimeDir',
			'import.meta.url': '__runtimeUrl'
		},
		loader: 'js',
		target: 'bun'
	});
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
				let contents = transpiler.transformSync(source);
				if (compute && name.endsWith('/index.mjs')) {
					contents = replaceOne(
						contents,
						'new Worker(options.entry)',
						'new Worker(new URL("./thread.js",import.meta.url))'
					);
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

				return { contents: `${header}\n${contents}`, loader: 'js' };
			});
		}
	};

	return plugin;
};
