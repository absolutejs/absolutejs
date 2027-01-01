import { afterEach, describe, expect, test } from 'bun:test';
import packageJson from '../../package.json';
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getAvailablePort } from '../helpers/ports';
import { waitForServer } from '../helpers/http';

const shouldRunPublishedBeta = process.env.ABSOLUTE_TEST_PUBLISHED_BETA === '1';
const shouldRunPublishedBrowser =
	process.env.ABSOLUTE_TEST_PUBLISHED_BROWSER === '1';
const aot = process.env.ABSOLUTE_TEST_AOT === '1';
const publishedPackageSpec = process.env.ABSOLUTE_TEST_PACKAGE_SPEC ?? 'beta';
const publishedBetaTest = shouldRunPublishedBeta ? test : test.skip;

const nativeFixture =
	process.platform === 'linux' &&
	Boolean(process.env.ABSOLUTE_TEST_PACKAGE_SPEC);
const tempRoots = new Set<string>();
const serverProcesses = new Set<ReturnType<typeof Bun.spawn>>();

const makeTempDir = async (name: string) => {
	const dir = await mkdtemp(join(tmpdir(), `${name}-`));
	tempRoots.add(dir);

	return dir;
};

const runProcess = async (
	command: string[],
	options: {
		cwd: string;
		env?: Record<string, string | undefined>;
		timeoutMs?: number;
	}
) => {
	const proc = Bun.spawn(command, {
		cwd: options.cwd,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			TELEMETRY_OFF: '1',
			...options.env
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const timeoutMs = options.timeoutMs ?? 120_000;
	const timeout = Bun.sleep(timeoutMs).then(() => {
		proc.kill();
		throw new Error(
			`Command timed out after ${timeoutMs}ms: ${command.join(' ')}`
		);
	});
	const exitCode = await Promise.race([proc.exited, timeout]);
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);
	if (exitCode !== 0) {
		throw new Error(
			`Command failed with code ${exitCode}: ${command.join(' ')}\n${stdout}\n${stderr}`
		);
	}

	return { stderr, stdout };
};

const stopProcess = async (proc: ReturnType<typeof Bun.spawn>) => {
	serverProcesses.delete(proc);
	try {
		proc.kill();
	} catch {
		// already exited
	}
	await proc.exited.catch(() => {});
};

const startCompiledServer = async (
	cwd: string,
	command: string[],
	port: number,
	env?: Record<string, string>
) => {
	const proc = Bun.spawn(command, {
		cwd,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			PORT: String(port),
			TELEMETRY_OFF: '1',
			...env
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	serverProcesses.add(proc);
	try {
		await waitForServer(`http://localhost:${port}/`, 80, 250);
	} catch (error) {
		proc.kill();
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text()
		]);
		throw new Error(
			`Published beta compiled server did not start: ${
				error instanceof Error ? error.message : String(error)
			}\n${stdout}\n${stderr}`,
			{ cause: error }
		);
	}

	return proc;
};

// Link a second library beside the entrypoint so a successful call also
// proves that the loader can resolve dependencies after relocation.
const buildNativeFixture = async (root: string) => {
	const cwd = join(root, 'square.native');
	await mkdir(cwd);
	await writeFile(
		join(root, 'multiply.c'),
		'int multiply(int a,int b){return a*b;}'
	);
	await writeFile(
		join(root, 'square.c'),
		'extern int multiply(int,int); int square(int n){return multiply(n,n);}'
	);
	await runProcess(
		['cc', '-shared', '-fPIC', '../multiply.c', '-o', 'libmultiply.so.1'],
		{ cwd }
	);
	await runProcess(
		[
			'cc',
			'-shared',
			'-fPIC',
			'../square.c',
			'-L.',
			'-l:libmultiply.so.1',
			'-Wl,-rpath,$ORIGIN',
			'-o',
			'square.so'
		],
		{ cwd }
	);
};

const writeAcceptanceApp = async (root: string) => {
	await mkdir(join(root, 'public'), { recursive: true });
	await mkdir(join(root, 'react/client'), { recursive: true });
	await mkdir(join(root, 'react/pages'), { recursive: true });
	await mkdir(join(root, 'src'), { recursive: true });

	await writeFile(
		join(root, 'package.json'),
		`${JSON.stringify(
			{
				dependencies: {
					'@absolutejs/absolute': publishedPackageSpec,
					'@absolutejs/compute':
						packageJson.dependencies['@absolutejs/compute'],
					'@vitejs/plugin-react': 'latest',
					elysia: packageJson.peerDependencies.elysia,
					react: 'latest',
					'react-dom': 'latest'
				},
				devDependencies: {
					typescript: packageJson.peerDependencies.typescript
				},
				name: 'absolute-compile-published-beta-acceptance',
				private: true,
				scripts: {
					compile:
						'absolute compile server.ts --config absolute.config.ts'
				},
				type: 'module'
			},
			null,
			'\t'
		)}\n`
	);

	await writeFile(
		join(root, 'absolute.config.ts'),
		`import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './dist',
	preRender: {
		crawl: true,
		enabled: true,
		routes: ['/']
	},
	publicDirectory: './public',
	reactDirectory: './react',
	root: '.'
});
`
	);

	if (nativeFixture) await buildNativeFixture(root);
	const square = nativeFixture
		? `import {dlopen} from 'bun:ffi';
function square(n:number) {
  const lib = dlopen(import.meta.dir + '/square.native/square.so',{square:{args:['i32'],returns:'i32'}});
  try {return lib.symbols.square(n);} finally {lib.close();}
}`
		: 'const square=(n:number)=>n*n;';
	await writeFile(
		join(root, 'square.ts'),
		`import {defineTask} from '@absolutejs/compute';
import {isMainThread} from 'node:worker_threads';
${square}
export default defineTask(import.meta.url, (n:number)=>{
  if(n===0) return {
    pid:process.pid,
    units:new Intl.NumberFormat("en",{style:"unit",unit:"meter"}).format(42),
    segmentCount:[...new Intl.Segmenter("en").segment("a\\u0301b")].length,
    square:square(6)
  };
  if(isMainThread) throw Error('expected a worker');
  const result=square(n);
  if(n===-1) process.exit(1);
  return {square:result,worker:true};
});`
	);
	await writeFile(
		join(root, 'server.ts'),
		`import { Elysia } from 'elysia';
import {bindTask,createPool} from '@absolutejs/compute';
import square from './square';
${
	nativeFixture
		? `import total from './tasks/total';
import images from './tasks/images';
const nativePool=createPool({isolation:'process',maxWorkers:1});
const processSquare=bindTask(nativePool,square);
const sum=bindTask(nativePool,total);
const imageSum=bindTask(nativePool,images);`
		: ''
}
const computeSquare=bindTask(createPool({maxWorkers:1}),square);
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { GoodPage } from './react/pages/good';
import { DefaultPage } from './react/pages/default';
import { lower } from './react/pages/lower';
import { MultiPage } from './react/pages/multi';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({
			Page: GoodPage,
			index: asset(manifest, 'GoodIndex')
		})
	)
	.get('/default', () =>
		handleReactPageRequest({
			Page: DefaultPage,
			index: asset(manifest, 'DefaultIndex')
		})
	)
	.get('/lower', () =>
		handleReactPageRequest({
			Page: lower,
			index: asset(manifest, 'LowerIndex')
		})
	)
	.get('/multi', () =>
		handleReactPageRequest({
			Page: MultiPage,
			index: asset(manifest, 'MultiIndex')
		})
	)
	.get('/api/recover', () => computeSquare.run(-1).catch(error => ({code:error.code})))
	${nativeFixture ? ".get('/api/images',()=>imageSum.run(new Int32Array([5,7]))).get('/api/total',()=>sum.run(new Int32Array([40,2]))).get('/api/empty',()=>sum.run(new Int32Array()))" : ''}
	${
		nativeFixture
			? `.get('/api/process',async ()=>{
		const {pid,...result}=await processSquare.run(0);
		return {...result,separate:pid!==process.pid && Number.isInteger(pid)};
	})`
			: ''
	}
	.get('/api/square', () => computeSquare.run(7))
	.get('/api/env', () => ({
		secret: process.env.COMPILE_ACCEPTANCE_SECRET ?? null
	}))
	.get('/api/runtime-file', () =>
		Bun.file(new URL('./src/runtime.txt', import.meta.url)).text()
	)
	.use(networking);
`
	);

	await writeFile(
		join(root, 'react/pages/good.tsx'),
		`import { useEffect, useState } from 'react';

export function GoodPage() {
	const [clientReady, setClientReady] = useState('CLIENT_PENDING');
	const [count, setCount] = useState(0);

	useEffect(() => {
		setClientReady('CLIENT_READY');
		import('../client/dynamicFeature').then((mod) => {
			document.querySelector('#dynamic-client')!.textContent = mod.message;
		});
		const worker = new Worker(new URL('../client/featureWorker.ts', import.meta.url), {
			type: 'module'
		});
		worker.onmessage = (event) => {
			document.querySelector('#worker-client')!.textContent = event.data;
			worker.terminate();
		};
		worker.postMessage('beta');
	}, []);

	return (
		<html>
			<head>
				<title>Compile Published Beta Acceptance</title>
				<link rel="stylesheet" href="/style.css" />
			</head>
			<body>
				<h1>GOOD_PAGE</h1>
				<p className="status">STYLE_READY</p>
				<p id="client-ready">{clientReady}</p>
				<p id="dynamic-client">DYNAMIC_PENDING</p>
				<p id="worker-client">WORKER_PENDING</p>
				<button id="increment" onClick={() => setCount(count + 1)}>
					Count {count}
				</button>
				<a href="/default">Default</a>
			</body>
		</html>
	);
}
`
	);

	await writeFile(
		join(root, 'react/pages/default.tsx'),
		`export default function DefaultExportPage() {
	return (
		<html>
			<body>
				<h1>DEFAULT_PAGE</h1>
			</body>
		</html>
	);
}

export { DefaultExportPage as DefaultPage };
`
	);

	await writeFile(
		join(root, 'react/pages/lower.tsx'),
		`export function lower() {
	return (
		<html>
			<body>
				<h1>LOWER_PAGE</h1>
			</body>
		</html>
	);
}
`
	);

	await writeFile(
		join(root, 'react/pages/multi.tsx'),
		`export function HelperComponent() {
	return <p>helper</p>;
}

export function MultiPage() {
	return (
		<html>
			<body>
				<h1>MULTI_PAGE</h1>
			</body>
		</html>
	);
}
`
	);

	await writeFile(
		join(root, 'react/client/dynamicFeature.ts'),
		`export const message = 'DYNAMIC_CLIENT_READY';
`
	);
	await writeFile(
		join(root, 'react/client/featureWorker.ts'),
		`self.onmessage = (event) => {
	self.postMessage(\`WORKER_CLIENT_READY_\${event.data}\`);
};
`
	);
	await writeFile(
		join(root, 'public/style.css'),
		`.status {
	color: rgb(12, 119, 92);
}
`
	);
	await writeFile(join(root, 'src/runtime.txt'), 'RUNTIME_FILE_READY\n');
};

const assertCompute = async (baseUrl: string) => {
	if (nativeFixture)
		expect(await (await fetch(`${baseUrl}/api/total`)).json()).toEqual({
			ok: true,
			value: { name: 'sum', total: 42 }
		});
	if (nativeFixture)
		expect(await (await fetch(`${baseUrl}/api/empty`)).json()).toEqual({
			error: { kind: 'Empty' },
			ok: false
		});
	if (nativeFixture)
		expect(await (await fetch(`${baseUrl}/api/images`)).json()).toBe(13);
	if (nativeFixture)
		expect(await (await fetch(`${baseUrl}/api/process`)).json()).toEqual({
			segmentCount: 2,
			separate: true,
			square: 36,
			units: '42 m'
		});
	const exit = await fetch(`${baseUrl}/api/recover`);
	expect(await exit.json()).toEqual({ code: 'EXIT' });
	const task = await fetch(`${baseUrl}/api/square`);
	expect(await task.json()).toEqual({ square: 49, worker: true });
};

type ComputeManifest = { compute: Record<string, string> };
const assertPreparedCompute = async (cwd: string) => {
	const port = await getAvailablePort();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PORT: String(port),
		TELEMETRY_OFF: '1'
	};
	await runProcess(['bun', 'run', 'absolute', 'prepare', 'server.ts'], {
		cwd,
		env
	});
	const runtime: ComputeManifest = JSON.parse(
		await readFile(join(cwd, 'dist', 'absolute-runtime.json'), 'utf8')
	);
	const paths = Object.keys(runtime.compute);
	expect(paths).toHaveLength(nativeFixture ? 9 : 3);
	const proc = Bun.spawn(
		['bun', 'run', 'absolute', 'start', 'server.ts', '--prebuilt'],
		{ cwd, env, stderr: 'inherit', stdout: 'ignore' }
	);
	serverProcesses.add(proc);
	const baseUrl = `http://localhost:${port}`;
	try {
		await waitForServer(`${baseUrl}/`, 80, 250);
		await assertCompute(baseUrl);
		await Promise.all(
			paths.map(async (name) => {
				const response = await fetch(
					`${baseUrl}/.absolute-compute/server/${name}`
				);
				expect(response.status).toBe(404);
			})
		);
	} finally {
		await stopProcess(proc);
	}
};

const assertHttpAcceptance = async (baseUrl: string) => {
	const assertPage = async (path: string, marker: string) => {
		const response = await fetch(`${baseUrl}${path}`);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(marker);
	};

	await assertCompute(baseUrl);
	await assertPage('/', 'GOOD_PAGE');
	await assertPage('/default', 'DEFAULT_PAGE');
	await assertPage('/lower', 'LOWER_PAGE');
	await assertPage('/multi', 'MULTI_PAGE');

	const css = await fetch(`${baseUrl}/style.css`);
	expect(css.status).toBe(200);
	expect(await css.text()).toContain('rgb(12, 119, 92)');

	const env = await fetch(`${baseUrl}/api/env`);
	expect(env.status).toBe(200);
	expect(await env.json()).toEqual({ secret: 'beta-secret' });

	const runtimeFile = await fetch(`${baseUrl}/api/runtime-file`);
	expect(runtimeFile.status).toBe(200);
	expect(await runtimeFile.text()).toContain('RUNTIME_FILE_READY');
};

const waitForEvaluate = async <T>(
	view: { evaluate: (script: string) => Promise<T> },
	script: string,
	predicate: (value: T) => boolean,
	timeoutMs = 5_000
) => {
	const start = performance.now();
	while (performance.now() - start < timeoutMs) {
		const value = await view.evaluate(script);
		if (predicate(value)) return value;
		await Bun.sleep(100);
	}
	const snapshot = await view.evaluate(
		"({ url: location.href, title: document.title, body: document.body?.innerHTML?.slice(0, 500) ?? '' })"
	);
	throw new Error(
		`Timed out waiting for browser expression: ${script}\n${JSON.stringify(snapshot)}`
	);
};

const requireWebViewResponse = async <T>(
	operation: Promise<T>,
	label: string,
	timeoutMs = 5_000
) =>
	Promise.race([
		operation,
		Bun.sleep(timeoutMs).then(() => {
			throw new Error(`Bun.WebView ${label} timed out.`);
		})
	]);

const assertBrowserAcceptance = async (baseUrl: string) => {
	if (!shouldRunPublishedBrowser) return;
	const { WebView } = Bun as unknown as {
		WebView?: new (options: Record<string, unknown>) => {
			addEventListener?: (
				type: string,
				listener: (event: { data?: unknown }) => void
			) => void;
			cdp?: (
				method: string,
				params?: Record<string, unknown>
			) => Promise<unknown>;
			click: (
				selector: string,
				options?: Record<string, unknown>
			) => Promise<void>;
			close: () => void;
			evaluate: <T = unknown>(script: string) => Promise<T>;
			navigate: (url: string) => Promise<void>;
		};
	};
	if (!WebView) return;

	const consoleErrors: unknown[] = [];
	const failedRequests: unknown[] = [];
	const isImplicitBrowserRequest = (url?: string) =>
		url ? new URL(url).pathname === '/favicon.ico' : false;
	let view: InstanceType<NonNullable<typeof WebView>> | undefined;

	try {
		view = new WebView({
			backend: 'chrome',
			height: 720,
			width: 1280,
			console: (type: string, ...args: unknown[]) => {
				if (type === 'error') consoleErrors.push(args);
			}
		});
		await requireWebViewResponse(
			view.navigate('about:blank'),
			'availability probe'
		);
		if (view.cdp && view.addEventListener) {
			await view.cdp('Network.enable');
			view.addEventListener('Network.loadingFailed', (event) => {
				failedRequests.push(event.data);
			});
			view.addEventListener('Network.responseReceived', (event) => {
				const data = event.data as
					| { response?: { status?: number; url?: string } }
					| undefined;
				const status = data?.response?.status;
				if (
					status &&
					status >= 400 &&
					!isImplicitBrowserRequest(data?.response?.url)
				)
					failedRequests.push(data);
			});
		}
	} catch (error) {
		console.warn(
			`Skipping Bun.WebView published compile probe: ${
				error instanceof Error ? error.message : String(error)
			}`
		);
		view?.close();

		return;
	}

	try {
		await view.navigate(baseUrl.replace('localhost', '127.0.0.1'));
		expect(
			await waitForEvaluate(
				view,
				"document.querySelector('h1')?.textContent ?? ''",
				(value) => value === 'GOOD_PAGE'
			)
		).toBe('GOOD_PAGE');
		expect(
			await waitForEvaluate(
				view,
				"document.querySelector('#client-ready')?.textContent ?? ''",
				(value) => value === 'CLIENT_READY'
			)
		).toBe('CLIENT_READY');
		expect(
			await waitForEvaluate(
				view,
				"document.querySelector('#dynamic-client')?.textContent ?? ''",
				(value) => value === 'DYNAMIC_CLIENT_READY'
			)
		).toBe('DYNAMIC_CLIENT_READY');
		expect(
			await waitForEvaluate(
				view,
				"document.querySelector('#worker-client')?.textContent ?? ''",
				(value) => value === 'WORKER_CLIENT_READY_beta'
			)
		).toBe('WORKER_CLIENT_READY_beta');
		expect(
			await view.evaluate<string>(
				"getComputedStyle(document.querySelector('.status')).color"
			)
		).toBe('rgb(12, 119, 92)');

		await view.click('#increment');
		await waitForEvaluate(
			view,
			"document.querySelector('#increment')?.textContent ?? ''",
			(value) => String(value).includes('1')
		);

		expect(consoleErrors).toEqual([]);
		expect(failedRequests).toEqual([]);
	} finally {
		view.close();
	}
};

afterEach(async () => {
	for (const proc of [...serverProcesses]) {
		await stopProcess(proc);
	}
	for (const root of [...tempRoots]) {
		await rm(root, { force: true, recursive: true }).catch(() => {});
		tempRoots.delete(root);
	}
});

describe('published beta compile acceptance', () => {
	publishedBetaTest(
		'compiles and runs a fresh npm beta app from only the copied executable',
		async () => {
			const appRoot = await makeTempDir('absolute-compile-published-app');
			await writeAcceptanceApp(appRoot);

			await runProcess(
				[
					'bun',
					'install',
					...(process.env.ABSOLUTE_TEST_OMIT_OPTIONAL === '1'
						? ['--omit', 'optional']
						: [])
				],
				{
					cwd: appRoot,
					timeoutMs: 120_000
				}
			);
			if (nativeFixture) {
				const compute = (...args: string[]) =>
					runProcess(['bun', 'run', 'absolute-compute', ...args], {
						cwd: appRoot
					});
				await compute('init', 'tasks/total', '--workspace');
				await compute('init', 'tasks/images');
				const images = join(appRoot, 'tasks', 'images.ts');
				const customized = (await readFile(images, 'utf8')).replace(
					'return library.symbols.',
					'return 1 + library.symbols.'
				);
				await writeFile(images, customized);
				await compute('upgrade', 'tasks/images', '--preserve');
				expect(
					(await readFile(images, 'utf8')).endsWith(customized)
				).toBe(true);
				const rust = join(appRoot, 'tasks', 'total.rs');
				const task = join(appRoot, 'tasks', 'total.ts');
				const original = await readFile(task, 'utf8');

				await writeFile(
					join(appRoot, 'tasks', 'report.types.rs'),
					`compute_types! {
    Reports;
    struct Summary { name: String, total: i32 }
    enum Issue { Empty, Invalid(String) }
}`
				);
				await writeFile(
					rust,
					`absolute_compute::bridge!();
include!("report.types.rs");
#[absolute_compute::task(Reports)]
pub fn summarize(values: &[i32]) -> Result<Summary, Issue> {
        if values.is_empty() {return Err(Issue::Empty);}
        Ok(Summary { name: "sum".to_owned(), total: compute_shared::total(values) as i32 })
}`
				);
				await expect(
					runProcess(
						['bun', 'run', 'absolute', 'prepare', 'server.ts'],
						{ cwd: appRoot }
					)
				).rejects.toThrow('Stale Rust binding');
				expect(await readFile(task, 'utf8')).toBe(original);
				await runProcess(
					['bun', 'run', 'absolute-compute', 'bind', 'tasks/total'],
					{ cwd: appRoot }
				);
				expect(await readFile(task, 'utf8')).toContain(
					'ok: true; value: { name: string; total: number }'
				);
			}
			await assertPreparedCompute(appRoot);
			if (nativeFixture) {
				expect(existsSync(join(appRoot, 'tasks', 'total.native'))).toBe(
					false
				);
				expect(existsSync(join(appRoot, 'tasks', 'target'))).toBe(
					false
				);
			}
			const compilePort = await getAvailablePort();
			await runProcess(
				['bun', 'run', 'compile', ...(aot ? ['--aot'] : [])],
				{
					cwd: appRoot,
					env: { PORT: String(compilePort) },
					timeoutMs: aot ? 420_000 : 180_000
				}
			);

			const outputs = await Promise.all(
				(aot
					? ['compiled-server', 'compiled-server.aot']
					: ['compiled-server']
				).map(async (file) => {
					const runRoot = await makeTempDir(
						'absolute-compile-published-run'
					);
					const output = join(runRoot, file);
					await copyFile(join(appRoot, file), output);
					if (file === 'compiled-server') await chmod(output, 0o755);

					return {
						command:
							file === 'compiled-server'
								? [output]
								: [
										process.execPath,
										'--aot-program-file',
										output
									],
						runRoot
					};
				})
			);
			await rm(appRoot, { force: true, recursive: true });
			for (const { command, runRoot } of outputs) {
				if (aot && nativeFixture && command.length === 1)
					await expect(
						runProcess(command, {
							cwd: runRoot,
							env: { ABSOLUTE_COMPUTE_AOT_WORKER: 'unknown' },
							timeoutMs: 10000
						})
					).rejects.toThrow(
						'Missing Compute IPC channel or build directory'
					);
				const port = await getAvailablePort();
				const proc = await startCompiledServer(runRoot, command, port, {
					COMPILE_ACCEPTANCE_SECRET: 'beta-secret',
					TMPDIR: runRoot
				});
				const baseUrl = `http://localhost:${port}`;

				try {
					await assertHttpAcceptance(baseUrl);
					await assertBrowserAcceptance(baseUrl);
				} finally {
					await stopProcess(proc);
				}
				if (nativeFixture) {
					const files = new Bun.Glob(
						'absolutejs-compiled-runtime-*/.absolute-compute/server/*/square.native/square.so'
					);
					const extracted = [
						...files.scanSync({
							absolute: true,
							cwd: runRoot,
							dot: true
						})
					];
					expect(extracted).toHaveLength(1);
					const [library] = extracted;
					if (!library) throw new Error('Missing native library');
					await writeFile(library, 'tampered');
					await expect(
						runProcess(command, {
							cwd: runRoot,
							env: { PORT: String(port), TMPDIR: runRoot },
							timeoutMs: 10000
						})
					).rejects.toThrow('Compute artifact mismatch');
				}
			}
		},
		aot ? 600_000 : 240_000
	);
});
