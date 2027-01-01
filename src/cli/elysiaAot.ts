import type { ElysiaGraph } from './elysiaGraph';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type CaptureOptions = {
	entry: string;
	env: Record<string, string>;
};

// The plugin evaluates the server module. Keep listeners, module caches and
// changes to the environment out of the compiler process.
const worker = `
import { aot } from 'elysia/plugin/aot/bun';
const entry = process.argv[2];
const result = await Bun.build({
	entrypoints: [entry],
	target: 'bun',
	// Emit just the registration module. Absolute's normal server build
	// subsequently resolves its Elysia imports alongside the app's imports.
	external: ['*'],
	define: { 'process.env.ABSOLUTE_CAPTURE_ROUTES': 'undefined' },
	plugins: [aot(entry, { define: {}, strip: false, treeShake: false })]
});
const [file] = result.outputs;
if (!result.success || result.outputs.length !== 1)
	throw new Error('Expected one Elysia registration module');
const source = await file.text();
const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(source);
if (!source.includes('Compiled.register(') || imports.some(({ path }) =>
	path !== 'elysia' && !path.startsWith('elysia/')))
	throw new Error('Elysia did not produce an isolated route manifest');
await Bun.write(process.argv[3], source);
try {
    const { captureRegistrationGraph } = await import(process.argv[4]);
    const graph = captureRegistrationGraph(globalThis[Symbol.for('absolutejs.captureApp')]);
    await Bun.write(process.argv[5], JSON.stringify(graph));
} catch {
    // Observations are optional. The registration module is authoritative.
}
process.exit(0);
`;

export const captureElysiaRoutes = async ({ entry, env }: CaptureOptions) => {
	const dir = join(dirname(entry), '_elysia');
	await mkdir(dir, { recursive: true });
	const script = join(dir, '_route_worker.mjs');
	const bridge = join(dir, '_route_capture.mjs');
	const observer = join(
		import.meta.dir,
		import.meta.file.endsWith('.ts') ? 'elysiaGraph.ts' : 'elysiaGraph.js'
	);
	const graph = join(dir, '_route_graph.json');
	const manifest = join(dir, '_route_manifest.mjs');
	try {
		await rm(manifest, { force: true });
		await rm(graph, { force: true });
		await writeFile(script, worker);
		await writeFile(
			bridge,
			`export default process.env.ABSOLUTE_CAPTURE_ROUTES === '1'
			? (globalThis[Symbol.for('absolutejs.captureApp')] = (await import(${JSON.stringify(entry)})).default) : undefined;`
		);
		const child = Bun.spawn(
			[process.execPath, script, bridge, manifest, observer, graph],
			{
				env: {
					...process.env,
					...env,
					ABSOLUTE_CAPTURE_ACTIONS: '1',
					ABSOLUTE_CAPTURE_ROUTES: '1',
					ABSOLUTE_COMPILED_RUNTIME: '1',
					ABSOLUTE_ELYSIA_AOT: '1',
					NODE_ENV: 'production'
				},
				stderr: 'inherit',
				stdout: 'inherit'
			}
		);
		if ((await child.exited) !== 0 || !(await Bun.file(manifest).exists()))
			throw new Error(
				'Elysia route capture failed. Check the server export and elysia/plugin/aot/bun, or disable compile.elysiaAot.'
			);
		const result: ElysiaGraph = await Bun.file(graph)
			.json()
			.catch(() => ({ kind: 'opaque' }));

		return result;
	} finally {
		await Promise.all(
			[script, bridge, graph].map((path) => rm(path, { force: true }))
		);
	}
};
