/* Runs in its own process (zone.js patches it globally). Prints one JSON
 * line: Elysia responses under zone.js and Angular zone-mode SSR output.
 * Usage: bun zoneProbe.ts <port> */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installAngularZoneRuntime } from '../../../src/angular/zoneRuntime';
import { downlevelAsyncForZone } from '../../../src/build/downlevelAsyncForZone';

const port = Number(process.argv[2]);

await installAngularZoneRuntime();
await import('@angular/compiler');
const { Component, provideZoneChangeDetection } = await import('@angular/core');
const { bootstrapApplication } = await import('@angular/platform-browser');
const { provideServerRendering, renderApplication } =
	await import('@angular/platform-server');
const { Elysia } = await import('elysia');

const app = new Elysia()
	.get('/async', async () => {
		await Bun.sleep(1);

		return { ok: true };
	})
	.get('/sync', () => 'sync')
	.listen(port);

const readRoute = async (path: string) => {
	const response = await fetch(`http://localhost:${port}${path}`);

	return response.text();
};

// Class source the way compiled Angular output carries it: native async.
const componentSource = `return class {
	note = 'pending';
	async ngOnInit() {
		await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 20));
		this.note = 'resolved after await';
	}
};`;

const isClass = (value: unknown): value is new () => unknown =>
	typeof value === 'function';

const renderNote = async (source: string) => {
	const Page: unknown = new Function(source)();
	if (!isClass(Page)) throw new Error('bad class');
	// The decorator registers the component definition on the class.
	Component({
		selector: 'zone-probe',
		standalone: true,
		template: '<p>{{ note }}</p>'
	})(Page);
	const html = await renderApplication(
		(context) =>
			bootstrapApplication(
				Page,
				{
					providers: [
						provideServerRendering(),
						provideZoneChangeDetection({ eventCoalescing: true })
					]
				},
				context
			),
		{
			document:
				'<html><head></head><body><zone-probe></zone-probe></body></html>',
			url: '/'
		}
	);

	return /<p>([^<]*)<\/p>/.exec(html)?.[1] ?? null;
};

/* Callbacks that return a ZoneAwarePromise from a plain function (not
 * `async`), which Bun mishandles unless zoneRuntime adopts it. */
const zoneAware = <Value>(value: Value) => Promise.resolve(value);

const probeDir = await mkdtemp(join(tmpdir(), 'absolute-zone-probe-'));

const buildWithPlugin = async () => {
	const entry = join(probeDir, 'entry.ts');
	await Bun.write(
		entry,
		`import value from 'zone-virtual:x'; console.log(value);`
	);
	const output = await Bun.build({
		entrypoints: [entry],
		plugins: [
			{
				name: 'zone-probe',
				setup(builder) {
					builder.onResolve(
						{ filter: /^zone-virtual:/ },
						({ path }) =>
							zoneAware({ namespace: 'zone-virtual', path })
					);
					builder.onLoad(
						{ filter: /.*/, namespace: 'zone-virtual' },
						() =>
							zoneAware({
								contents: 'export default "built"',
								loader: 'js' as const
							})
					);
				}
			}
		],
		throw: false
	});
	const [artifact] = output.outputs;
	if (!output.success || !artifact) return 'failed';

	return (await artifact.text()).includes('"built"')
		? 'built'
		: 'wrong output';
};

const importThroughRuntimePlugin = async () => {
	Bun.plugin({
		name: 'zone-probe-runtime',
		setup(builder) {
			// Runtime plugins cannot be wrapped (Bun.plugin is read-only),
			// so the supported form is an async callback.
			builder.onLoad({ filter: /\.zoneprobe$/ }, async () => {
				await zoneAware(undefined);

				return {
					contents: 'export default "loaded"',
					loader: 'js' as const
				};
			});
		}
	});
	const file = join(probeDir, 'module.zoneprobe');
	await Bun.write(file, '');
	const loaded: unknown = await import(file);
	if (typeof loaded !== 'object' || loaded === null) return 'failed';

	return String(Reflect.get(loaded, 'default'));
};

const rewrite = () =>
	new HTMLRewriter()
		.on('p', {
			element: (element) =>
				zoneAware(undefined).then(() => {
					element.setInnerContent('rewritten');
				})
		})
		.transform(new Response('<p>original</p>'))
		.text();

const errorServer = Bun.serve({
	port: 0,
	error: () => zoneAware(new Response('handled', { status: 500 })),
	fetch() {
		throw new Error('probe');
	}
});
const readError = async () =>
	(await fetch(`http://localhost:${errorServer.port}/`)).text();

/* What Svelte's server renderer does with an `await` in a component: an
 * async function's (native) result checked against the global Promise. */
const asyncResult = async () => 'value';
const instanceofChecks = () => ({
	asyncResult: asyncResult() instanceof Promise,
	plainThenable: { then: () => undefined } instanceof Promise,
	zoneAware: zoneAware('value') instanceof Promise
});

type ProbeResult = {
	asyncRoute: string;
	build: string;
	downleveledNote: string | null;
	errorHandler: string;
	instanceofChecks: ReturnType<typeof instanceofChecks>;
	nativeAsyncNote: string | null;
	promiseName: string;
	rewriter: string;
	runtimePlugin: string;
	syncRoute: string;
};

const result: ProbeResult = {
	asyncRoute: await readRoute('/async'),
	build: await buildWithPlugin(),
	downleveledNote: await renderNote(
		downlevelAsyncForZone(componentSource, 'probe.js')
	),
	errorHandler: await readError(),
	instanceofChecks: instanceofChecks(),
	nativeAsyncNote: await renderNote(componentSource),
	promiseName: globalThis.Promise.name,
	rewriter: await rewrite(),
	runtimePlugin: await importThroughRuntimePlugin(),
	syncRoute: await readRoute('/sync')
};
console.log(JSON.stringify(result));
await app.stop();
errorServer.stop(true);
await rm(probeDir, { force: true, recursive: true });
process.exit(0);
