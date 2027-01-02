import { computeTasks } from '../../build/computeTasks';
import { env } from 'bun';
import { withStaticLocales } from '../../utils/staticLocales';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { resolveClusterPlan } from '../../core/clusterPlan';
import { isWorkerBusMessage } from '../../core/workerBus';
import type { ClusterConfig } from '../../../types/cluster';
import type { StaticConfig } from '../../../types/build';
import type { DbScripts } from '../../../types/cli';
import {
	DEFAULT_PORT,
	MAX_ERROR_LENGTH,
	MILLISECONDS_IN_A_SECOND,
	SIGINT_EXIT_CODE,
	SIGTERM_EXIT_CODE
} from '../../constants';
import { getDurationString } from '../../utils/getDurationString';
import { stripStringsAndComments } from '../../utils/stripStringsAndComments';
import {
	deregisterInstance,
	registerInstance,
	resolveProjectName
} from '../../utils/instanceRegistry';
import { loadIslandRegistryBuildInfo } from '../../build/islandEntries';
import { resolveProductionServerDefine } from '../../build/resolveBuildMode';
import { createIslandRegistryDefinitionPlugin } from '../../build/islandRegistryTransform';
import { createRoutePagesPlugin } from '../../build/routePagesPlugin';
import { createBunStringRawUnicodePlugin } from '../../build/bunStringRawUnicodePlugin';
import { finalizeAbsoluteMobileCompatibilityBuild } from '../../mobile/buildPipeline';
import { beginMobileBuild } from '../mobileBuild';
import { installAbsoluteMobileAuthEnvironment } from '../../mobile/nativeAuth';
import { normalizeAbsoluteMobileConfig } from '../../mobile/config';
import { deferBuildLockSignalExit } from '../../utils/buildDirectoryLock';
import { loadConfig } from '../../utils/loadConfig';
import { staticRouteExpander } from '../../build/staticRouteExpansion';
import { REVALIDATE_TOKEN_ENV } from '../../core/staticRuntimeOptions';
import type { ExpandStaticRoutes } from '../../../types/staticRoutes';
import {
	readProductionRuntime,
	writeProductionRuntime
} from '../../core/productionRuntime';
import { formatTimestamp } from '../../utils/startupBanner';
import { sendTelemetryEvent } from '../telemetryEvent';
import { createElysiaOpenApiTypeboxPlugin } from '../elysiaOpenApiTypeboxPlugin';
import {
	createOptionalPeerPlugin,
	resolveServerBundleExternals
} from '../serverBundleExternals';
import { createNextPackagesPlugin } from '../../build/nextPackagesPlugin';
import { createReactShimAliasPlugin } from '../../build/reactShimAliasPlugin';
import {
	COMPOSE_PATH,
	killStaleProcesses,
	readDbScripts,
	startDatabase,
	stopDatabase
} from '../utils';
import { buildForgivingMissingExports } from '../../build/missingExports';
import { createAssetUrlPlugin } from '../../build/assetUrlPlugin';

const cliTag = (color: string, message: string) =>
	`\x1b[2m${formatTimestamp()}\x1b[0m ${color}[cli]\x1b[0m ${color}${message}\x1b[0m`;

const resolvePackageVersion = (candidates: string[]) => {
	for (const candidate of candidates) {
		const version = readPackageVersion(candidate);
		if (version) {
			return version;
		}
	}

	return '';
};

const readPackageVersion = (candidate: string) => {
	try {
		const pkg = JSON.parse(readFileSync(candidate, 'utf-8'));
		if (pkg.name !== '@absolutejs/absolute') return null;
		const ver: string = pkg.version;

		return ver;
	} catch {
		/* try next candidate */
	}

	return null;
};

const resolveBuildModule = async (candidates: string[]) => {
	const [candidate, ...remaining] = candidates;
	if (!candidate) {
		return undefined;
	}

	const mod = await tryImportBuild(candidate);
	if (mod) {
		return mod;
	}

	return resolveBuildModule(remaining);
};

const tryImportBuild = async (candidate: string) => {
	try {
		const mod = await import(candidate);

		const buildFn: typeof import('../../core/build').build = mod.build;

		return buildFn;
	} catch {
		return null;
	}
};

const handleBundleFailure = (
	serverBundle: {
		logs: Array<{ level: string; message?: { toString(): string } }>;
	},
	bundleStart: number,
	serverEntry: string
) => {
	serverBundle.logs.forEach((log) => {
		console.error(log);
	});
	sendTelemetryEvent('start:bundle-error', {
		durationMs: Math.round(performance.now() - bundleStart),
		entry: serverEntry,
		message:
			serverBundle.logs
				.find((log) => log.level === 'error')
				?.message?.toString()
				.slice(0, MAX_ERROR_LENGTH) ?? 'Unknown error'
	});
	console.error(cliTag('\x1b[31m', 'Server bundle failed.'));
	process.exit(1);
};

const resolveJsxDevRuntimeCompatPath = () => {
	const candidates = [
		resolve(
			import.meta.dir,
			'..',
			'..',
			'dist',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(import.meta.dir, '..', '..', 'react', 'jsxDevRuntimeCompat.js'),
		resolve(import.meta.dir, '..', '..', 'react', 'jsxDevRuntimeCompat.ts'),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'dist',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'react',
			'jsxDevRuntimeCompat.js'
		),
		resolve(
			import.meta.dir,
			'..',
			'..',
			'..',
			'src',
			'react',
			'jsxDevRuntimeCompat.ts'
		)
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	return resolve(
		import.meta.dir,
		'..',
		'..',
		'react',
		'jsxDevRuntimeCompat.js'
	);
};

const jsxDevRuntimeCompatPath = resolveJsxDevRuntimeCompatPath();

type StartOptions = {
	prebuilt?: boolean;
	prepareOnly?: boolean;
	/** Leave `config.static` unrendered. Set by `absolute export`, which
	 *  runs the pre-render itself over the routes it is exporting, so the
	 *  pass happens once rather than twice. */
	skipPrerender?: boolean;
};

/** What a prepare-only run produced, for a caller that has to do something
 *  with the build rather than serve it. */
export type PreparedBuild = {
	absoluteVersion: string;
	/** Fills the patterns in `static.routes` from this project's file
	 *  routes, for the pre-render pass the caller runs. */
	expandStaticRoutes: ExpandStaticRoutes;
	/** The bundled server, runnable for a pre-render pass. */
	outputPath: string;
	resolvedOutdir: string;
	staticConfig: StaticConfig | undefined;
};

type RunPreparedServerOptions = {
	absoluteVersion: string;
	bundleDurationMs: number;
	cluster?: boolean | ClusterConfig;
	/** Whether the config asks the server to terminate TLS itself. */
	https?: boolean;
	configPath?: string;
	frameworks: string[];
	outdir?: string;
	outputPath: string;
	port: number;
	prebuilt: boolean;
	resolvedOutdir: string;
	/** The config's revalidation token, when this run loaded the config
	 *  from source. Handed to the server through its environment, never
	 *  written down. */
	revalidateToken?: string;
	serverEntry: string;
	totalDuration: number;
};

const prerenderStaticPages = async (
	outputPath: string,
	prerenderPort: number,
	resolvedOutdir: string,
	staticConfig: import('../../../types/build').StaticConfig,
	absoluteVersion: string,
	expandRoutes: ExpandStaticRoutes,
	configPath?: string
) => {
	const prerenderStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', 'Pre-rendering static pages'));

	const {
		formatPrerenderFailure,
		formatPrerenderWarning,
		prerenderWithServer
	} = await import('../../core/prerender');

	try {
		killStaleProcesses(prerenderPort);
		const result = await prerenderWithServer(
			outputPath,
			prerenderPort,
			resolvedOutdir,
			staticConfig,
			{
				ABSOLUTE_BUILD_DIR: resolvedOutdir,
				// Transient prerender server — don't let it self-register in
				// the global instance registry.
				ABSOLUTE_INSTANCE_MANAGED: '1',
				ABSOLUTE_VERSION: absoluteVersion,
				FORCE_COLOR: '0',
				NODE_ENV: 'production',
				...(configPath ? { ABSOLUTE_CONFIG: configPath } : {})
			},
			undefined,
			expandRoutes
		);
		const prerenderDuration = getDurationString(
			performance.now() - prerenderStart
		);
		console.log(
			` \x1b[2m(${result.routes.size} pages, ${prerenderDuration})\x1b[0m`
		);
		for (const failure of result.failures) {
			console.warn(cliTag('\x1b[33m', formatPrerenderFailure(failure)));
		}
		for (const warning of result.warnings) {
			console.warn(cliTag('\x1b[33m', formatPrerenderWarning(warning)));
		}
	} catch (err) {
		console.error(
			cliTag('\x1b[33m', 'Pre-rendering failed, pages will use SSR.')
		);
		console.error(err);
	}
};

const runPreparedServer = async ({
	absoluteVersion,
	bundleDurationMs,
	cluster,
	configPath,
	frameworks,
	https = false,
	outdir,
	outputPath,
	port,
	prebuilt,
	resolvedOutdir,
	revalidateToken,
	serverEntry,
	totalDuration
}: RunPreparedServerOptions) => {
	const usesDocker = existsSync(resolve(COMPOSE_PATH));
	const scripts: DbScripts | null = usesDocker ? await readDbScripts() : null;

	if (scripts) await startDatabase(scripts);

	let cleaning = false;
	const sessionStart = Date.now();
	sendTelemetryEvent('start:start', {
		buildDurationMs: Math.max(
			0,
			Math.round(totalDuration) - bundleDurationMs
		),
		bundleDurationMs,
		entry: serverEntry,
		frameworks,
		totalDurationMs: Math.round(totalDuration)
	});

	const clusterPlan = resolveClusterPlan(cluster);
	if (clusterPlan.reason !== undefined)
		console.log(
			`[absolutejs] clustering requested but not used: ${clusterPlan.reason}`
		);

	const spawnWorker = (index: number) =>
		Bun.spawn(['bun', 'run', outputPath], {
			cwd: process.cwd(),
			env: {
				...process.env,
				/* Tells the networking plugin to bind with reusePort, which is
				 * what lets every worker share the port. Only set when there
				 * is more than one, so a single-process server keeps the plain
				 * bind and with it the loud EADDRINUSE. */
				...(clusterPlan.workers > 1
					? {
							ABSOLUTE_CLUSTER_WORKER: String(index),
							ABSOLUTE_CLUSTER_WORKERS: String(
								clusterPlan.workers
							)
						}
					: {}),
				ABSOLUTE_BUILD_DIR: resolvedOutdir,
				ABSOLUTE_BUILD_DURATION: String(Math.round(totalDuration)),
				// The parent CLI owns this server's registry entry, so the child's
				// runtime (networking plugin) must not self-register.
				ABSOLUTE_INSTANCE_MANAGED: '1',
				ABSOLUTE_VERSION: absoluteVersion,
				FORCE_COLOR: '1',
				NODE_ENV: 'production',
				// The environment's own value wins over the config's.
				...(revalidateToken && !process.env[REVALIDATE_TOKEN_ENV]
					? { [REVALIDATE_TOKEN_ENV]: revalidateToken }
					: {}),
				...(configPath ? { ABSOLUTE_CONFIG: configPath } : {})
			},
			/* Workers share nothing in memory, so what one of them changes
			 * (a cached value cleared, a live page told to refresh) is
			 * passed to the others (core/workerBus.ts). */
			...(clusterPlan.workers > 1
				? {
						ipc: (message: unknown, from: Bun.Subprocess) => {
							if (!isWorkerBusMessage(message)) return;
							workers
								.filter((worker) => worker !== from)
								.forEach((worker) => worker.send(message));
						}
					}
				: {}),
			stderr: 'inherit',
			stdin: 'inherit',
			stdout: 'inherit'
		});

	const workers: Bun.Subprocess[] = [];
	workers.push(
		...Array.from({ length: clusterPlan.workers }, (_, index) =>
			spawnWorker(index)
		)
	);
	/* The registry, the telemetry and the cleanup below all predate
	 * clustering and speak of one child. The first worker stands for the
	 * group for those purposes; `workers` is what actually gets signalled
	 * and waited on. */
	const [serverProcess] = workers;
	if (!serverProcess) throw new Error('Failed to start the server process.');
	if (clusterPlan.workers > 1)
		console.log(
			`[absolutejs] ${clusterPlan.workers} workers sharing the port`
		);

	// Publish the production server to the global registry so `absolute ps`
	// can see/stop it. The child is `bun run <bundle>`; killing this parent
	// (controllerPid) tears the child down via the cleanup handler below.
	const relaunchCommand = [
		process.execPath,
		process.argv[1] ?? '',
		'start',
		serverEntry,
		...(outdir ? ['--outdir', outdir] : []),
		...(configPath ? ['--config', configPath] : []),
		...(prebuilt ? ['--prebuilt'] : [])
	].filter((part) => part.length > 0);
	registerInstance({
		command: relaunchCommand,
		configPath: configPath ?? null,
		controllerPid: process.pid,
		cwd: process.cwd(),
		frameworks,
		host: env.ABSOLUTE_HOST ?? env.HOST ?? 'localhost',
		https:
			env.ABSOLUTE_HTTPS === 'true' ||
			env.ABSOLUTE_TLS_CERT !== undefined ||
			https,
		logFile: null,
		name: resolveProjectName(process.cwd()),
		pid: process.pid,
		port,
		ppid: process.ppid,
		source: 'start',
		startedAt: new Date().toISOString()
	});

	const cleanup = async (exitCode = 0) => {
		if (cleaning) return;
		cleaning = true;
		deregisterInstance(process.pid);
		sendTelemetryEvent('start:session-duration', {
			duration: Math.round(
				(Date.now() - sessionStart) / MILLISECONDS_IN_A_SECOND
			),
			entry: serverEntry
		});
		/* Every worker, not just the first. Each one drains its own
		 * in-flight requests (see src/core/gracefulShutdown.ts), so this
		 * waits for all of them — signalling one and exiting would make
		 * clustering silently undo the draining. */
		for (const worker of workers) {
			try {
				worker.kill();
			} catch {
				/* process already exited */
			}
		}
		await Promise.all(workers.map((worker) => worker.exited));
		if (scripts) await stopDatabase(scripts);
		process.exit(exitCode);
	};

	/* The build directory lock registered its own signal handlers while the
	 * build ran, ahead of these, and they exit the process — so `cleanup`
	 * never ran: workers were signalled from the `exit` listener below and
	 * left to drain with nothing waiting for them, the instance stayed in
	 * the registry and a managed database was never stopped. From here on
	 * shutdown is this function's. */
	deferBuildLockSignalExit();
	/* A second signal exits at once. Until now any signal did, by way of
	 * the lock's handler; waiting on `cleanup` must not cost the operator
	 * the ability to stop a shutdown that is stuck. */
	const onSignal = (immediateExitCode: number) => {
		if (cleaning) process.exit(immediateExitCode);
		void cleanup(0);
	};
	process.on('SIGINT', () => onSignal(SIGINT_EXIT_CODE));
	process.on('SIGTERM', () => onSignal(SIGTERM_EXIT_CODE));
	/* However this process ends, the server it spawned ends with it. Another
	 * signal handler can exit first: the build directory lock's releases
	 * the lock and exits, and it is registered while the build runs, before
	 * the handlers above, so on SIGTERM cleanup never ran and every
	 * `absolute start` that had built left its server holding the port
	 * (the framework's integration runs stranded a dozen, 2026-11-02).
	 * `exit` listeners run synchronously on any exit, process.exit included. */
	process.on('exit', () => {
		for (const worker of workers) {
			try {
				worker.kill();
			} catch {
				/* already exited */
			}
		}
	});

	const exitCode = await serverProcess.exited;
	if (cleaning) return;

	console.error(cliTag('\x1b[31m', `Server exited with code ${exitCode}.`));
	sendTelemetryEvent('start:server-exit', {
		entry: serverEntry,
		exitCode
	});
	if (scripts) await stopDatabase(scripts);
	process.exit(exitCode);
};

export const start = async (
	serverEntry: string,
	outdir?: string,
	configPath?: string,
	options: StartOptions = {}
) => {
	if (options.prebuilt && options.prepareOnly) {
		throw new Error(
			'A production start cannot be prebuilt and prepare-only.'
		);
	}

	const port = Number(env.PORT) || DEFAULT_PORT;
	killStaleProcesses(port);

	const entryName = basename(serverEntry).replace(/\.[^.]+$/, '');
	/* `--prebuilt` reads the config its build wrote rather than importing
	 * `absolute.config.ts`, so it cannot know the project's
	 * `buildDirectory` before it has found the build. It keeps the `dist`
	 * default; a project whose config says something else passes
	 * `--outdir`, and the error below says so. A fresh start resolves the
	 * directory from the config further down, once it is loaded. */
	const prebuiltOutdir = resolve(outdir ?? 'dist');

	// ── Resolve package version ─────────────────────────────────────
	const absoluteVersion = resolvePackageVersion([
		resolve(import.meta.dir, '..', '..', '..', 'package.json'),
		resolve(import.meta.dir, '..', '..', 'package.json')
	]);
	// A prebuilt start reads the config its build wrote
	// (productionRuntime.ts) rather than importing absolute.config.ts,
	// which also loads everything the config imports into this process.
	const builtConfig = options.prebuilt
		? readProductionRuntime(prebuiltOutdir)
		: null;
	const buildConfig = builtConfig ?? (await loadConfig(configPath));
	/* `--outdir`, else what the config declares, else `dist`. The config's
	 * `buildDirectory` used to be overwritten before it was read, so this
	 * command always wrote `dist` while `absolute build` wrote `build` and
	 * the server's own `prepare()` read a third directory. */
	const resolvedOutdir =
		outdir === undefined && builtConfig === null
			? resolve(buildConfig.buildDirectory ?? 'dist')
			: prebuiltOutdir;
	buildConfig.buildDirectory = resolvedOutdir;
	buildConfig.mode = 'production';
	if (buildConfig.mobile)
		installAbsoluteMobileAuthEnvironment(
			process.cwd(),
			normalizeAbsoluteMobileConfig(buildConfig.mobile, process.cwd())
		);

	const frameworks = [
		buildConfig.reactDirectory && 'react',
		buildConfig.htmlDirectory && 'html',
		buildConfig.htmxDirectory && 'htmx',
		buildConfig.svelteDirectory && 'svelte',
		buildConfig.vueDirectory && 'vue',
		buildConfig.angularDirectory && 'angular'
	].filter((val): val is string => Boolean(val));
	const outputPath = resolve(resolvedOutdir, `${entryName}.js`);

	if (options.prebuilt) {
		if (!existsSync(outputPath)) {
			/* The likeliest cause, now that `absolute build` honours the
			 * config: the build wrote the directory the config declares and
			 * this looked in `dist`, which `--prebuilt` cannot know better
			 * than because it deliberately does not import the config. */
			const advice =
				outdir === undefined
					? 'A prebuilt start looks in `dist` unless told otherwise, and does not read absolute.config.ts. If your config sets a different `buildDirectory`, pass `--outdir <that directory>`.'
					: 'Run `absolute prepare` (or `absolute build`) into that directory first.';

			throw new Error(
				`Prepared production server not found: ${outputPath}\n${advice}`
			);
		}

		return runPreparedServer({
			absoluteVersion,
			bundleDurationMs: 0,
			cluster: buildConfig.cluster,
			configPath,
			frameworks,
			https: buildConfig.tls !== undefined,
			outdir,
			outputPath,
			port,
			prebuilt: true,
			resolvedOutdir,
			serverEntry,
			totalDuration: 0
		});
	}

	// Before anything is built: every unmet requirement costs nothing but the
	// check, and they are reported together.
	const mobileCapture = buildConfig.mobile
		? beginMobileBuild({
				entry: serverEntry,
				mobile: buildConfig.mobile,
				projectRoot: process.cwd()
			})
		: undefined;

	// ── Run build step ──────────────────────────────────────────────
	const buildStepStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', `Building assets`));

	try {
		const build = await resolveBuildModule([
			resolve(import.meta.dir, '..', '..', 'core', 'build'),
			resolve(import.meta.dir, '..', 'build')
		]);
		if (!build) throw new Error('Could not locate build module');
		await build(buildConfig);
		rmSync(join(resolvedOutdir, '_prerendered'), {
			force: true,
			recursive: true
		});
	} catch (err) {
		console.error(cliTag('\x1b[31m', 'Build step failed.'));
		console.error(err);
		process.exit(1);
	}

	const buildStepDuration = getDurationString(
		performance.now() - buildStepStart
	);
	console.log(` \x1b[2m(${buildStepDuration})\x1b[0m`);

	// ── Bundle production server ─────────────────────────────────────
	const bundleStart = performance.now();
	process.stdout.write(cliTag('\x1b[36m', `Bundling production server`));

	const stubPlugin: import('bun').BunPlugin = {
		name: 'stub-framework-sources',
		setup(bld) {
			bld.onLoad({ filter: /\.(svelte|vue)$/ }, () => ({
				contents: 'export default {}',
				loader: 'js'
			}));
			bld.onLoad({ filter: /devBuild\.ts$/ }, () => ({
				contents: 'export const devBuild = () => {}',
				loader: 'js'
			}));
			bld.onLoad({ filter: /core\/build\.ts$/ }, () => ({
				contents: 'export const build = () => ({})',
				loader: 'js'
			}));
			bld.onLoad({ filter: /src\/build\.ts$/ }, () => ({
				contents:
					'export const build = () => ({}); export const devBuild = () => {};',
				loader: 'js'
			}));
			// Stub HMR plugin — only used in dev mode
			bld.onLoad({ filter: /plugins\/hmr\.ts$/ }, () => ({
				contents: 'export const hmr = () => (app) => app;',
				loader: 'js'
			}));
			// Stub dev modules — only used during HMR/dev builds
			bld.onLoad(
				{
					filter: /dev\/(assetStore|clientManager|webSocket|moduleVersionTracker|buildHMRClient|serverEntryWatcher)\.ts$/
				},
				() => ({
					contents:
						'export const startServerEntryWatcher = () => {}; export const isAtomicWriteTemp = () => false;',
					loader: 'js'
				})
			);
			// The rebuild driver is dev-only too, but unlike its siblings it is
			// reached from the module server's `warmPage`, so the bundler
			// follows it and then fails to link the dev exports the stubs above
			// removed. Stubbing it here cuts that edge instead of forcing every
			// module it touches to keep a production-shaped surface.
			bld.onLoad({ filter: /dev\/rebuildTrigger\.ts$/ }, () => ({
				contents:
					'export const triggerRebuild = () => {}; export const queueFileChange = () => {}; export const drainPendingQueue = () => {};',
				loader: 'js'
			}));
			// Stub telemetry — not needed in production bundle
			bld.onLoad(
				{ filter: /cli\/(telemetryEvent|scripts\/telemetry)\.ts$/ },
				() => ({
					contents:
						'export const sendTelemetryEvent = () => {}; export const getTelemetryConfig = () => null; export const telemetry = () => {};',
					loader: 'js'
				})
			);
			// Stub react-dom legacy browser SSR renderer — only
			// renderToReadableStream (from the bun production file) is used;
			// renderToString / renderToStaticMarkup add ~4 000 lines of dead code.
			bld.onLoad(
				{
					filter: /react-dom-server-legacy\.browser\.(production|development)\.js$/
				},
				() => ({
					contents:
						'exports.renderToString = undefined; exports.renderToStaticMarkup = undefined;',
					loader: 'js'
				})
			);
			bld.onResolve({ filter: /^react\/jsx-dev-runtime$/ }, () => ({
				path: jsxDevRuntimeCompatPath
			}));
			// Stub debug — it's pulled in transitively (e.g. via @node-saml) and
			// is a no-op in production anyway. Stubbing it also eliminates ms,
			// has-flag, and supports-color from the bundle. `module.exports.default`
			// must point back at the factory: CJS consumers compiled with TS's
			// `__importDefault` (e.g. @node-saml/node-saml's
			// `(0, debug_1.default)("node-saml")`) read `.default` directly, and
			// without it the bundle crashes with "debug_1.default is not a function".
			bld.onLoad({ filter: /node_modules\/debug/ }, () => ({
				contents:
					'module.exports = () => { const noop = () => {}; noop.enabled = false; return noop; }; module.exports.enable = () => {}; module.exports.disable = () => {}; module.exports.enabled = () => false; module.exports.default = module.exports;',
				loader: 'js'
			}));
			bld.onLoad({ filter: /\.ts$/ }, async (args) => {
				if (args.path.includes('node_modules')) return undefined;
				const normalizedPath = args.path.replace(/\\/g, '/');
				if (normalizedPath.includes('/src/angular/')) return undefined;
				const text = await Bun.file(args.path).text();
				// Stub real Angular component sources so the (React/Vue/Svelte)
				// server bundle doesn't pull in externalized Angular. Strip
				// strings + comments first so docs/examples that merely mention
				// `@Component` in text aren't false-flagged. The raw check is a
				// cheap fast-path that avoids the lexer for unrelated files.
				if (
					text.includes('@Component') &&
					stripStringsAndComments(text).includes('@Component')
				) {
					return {
						contents: 'export default {}',
						loader: 'js'
					};
				}

				return undefined;
			});
		}
	};

	// Rewrite the island registry's eager cross-framework component imports to
	// lazy `{ source, export }` definitions so the production server bundle
	// doesn't try to statically import (stubbed) framework component sources.
	// The runtime resolves them lazily via dynamic import. See
	// build/islandRegistryTransform.ts.
	const islandRegistrySpec = buildConfig.islands?.registry;
	const islandRegistryInfo = islandRegistrySpec
		? await loadIslandRegistryBuildInfo(resolve(islandRegistrySpec))
		: undefined;
	const islandRegistryPlugin = islandRegistryInfo
		? createIslandRegistryDefinitionPlugin(islandRegistryInfo)
		: undefined;

	// Svelte pages are separate bundles that import `svelte` from
	// node_modules when they load. A second copy inlined here has its own
	// component context, so a page calling `getContext` / `setContext` (the
	// Svelte router does) failed with `lifecycle_outside_component`. Keep
	// the one copy external.
	//
	// React islands are the same: the runtime imports each island's source
	// when it first renders, and that source imports `react` from
	// node_modules. With React inlined here the island's hooks ran against a
	// React the renderer never set up (`ReactSharedInternals.H` is null).
	const hasReactIslands =
		islandRegistryInfo?.definitions.some(
			(definition) => definition.framework === 'react'
		) ?? false;
	// Vue the same way: a page module imports `vue` from node_modules and
	// installs its router on that copy, so a second copy inlined here
	// rendered every routed page's <RouterView> as nothing (the router it
	// looked up was on the other copy).
	const sharedPageRuntimes = [
		...(buildConfig.svelteDirectory ? ['svelte', 'svelte/*'] : []),
		...(buildConfig.vueDirectory ? ['vue', 'vue/*', '@vue/*'] : []),
		...(buildConfig.reactDirectory && hasReactIslands
			? ['react', 'react/*', 'react-dom', 'react-dom/*']
			: [])
	];
	const compute = computeTasks(resolvedOutdir);
	const serverBundle = await buildForgivingMissingExports({
		define: resolveProductionServerDefine(buildConfig),
		entrypoints: [resolve(serverEntry)],
		external: [
			...resolveServerBundleExternals(buildConfig),
			...sharedPageRuntimes
		],
		outdir: resolvedOutdir,
		plugins: [
			// React pages are bundled from source here: their imported
			// images and fonts are URLs, as in the build (assetUrlPlugin.ts).
			createAssetUrlPlugin(resolvedOutdir),
			compute.plugin,
			createOptionalPeerPlugin(),
			createReactShimAliasPlugin(),
			createNextPackagesPlugin(),
			...(islandRegistryPlugin ? [islandRegistryPlugin] : []),
			// The same route-page splitting the browser build applies, so
			// the server renders the boundaries the browser hydrates.
			createRoutePagesPlugin(),
			...(mobileCapture ? [mobileCapture.createPlugin()] : []),
			createElysiaOpenApiTypeboxPlugin(),
			stubPlugin,
			createBunStringRawUnicodePlugin()
		],
		// A linked map beside the bundle: Bun applies it to stack traces, so a
		// production error points at src/backend/server.ts and the page
		// component's source. The build dir is the static root, but
		// serverOnlyStaticFiles keeps the bundle and its map off it.
		sourcemap: 'linked',
		target: 'bun',
		// Default `throw: true` on newer Bun makes a build error
		// bubble out as `AggregateError: Bundle failed` with no
		// detail; `handleBundleFailure` below already iterates
		// `serverBundle.logs` and prints each entry, so we want the
		// failure-as-data shape instead.
		throw: false
	});

	if (!serverBundle.success) {
		handleBundleFailure(serverBundle, bundleStart, serverEntry);
	}

	if (!existsSync(outputPath)) {
		console.error(
			cliTag('\x1b[31m', `Expected output not found: ${outputPath}`)
		);
		process.exit(1);
	}

	// Rewrite the user server bundle's bare `@angular/*` imports to the same
	// vendor file paths every other bundle uses. Without this, the user's
	// server bundle resolves `@angular/core` from node_modules at startup
	// (via the static `import "@angular/compiler"` baked into the dist) while
	// the SSR page bundles import from the vendor — two module instances,
	// NG0201 on the first request. Read the vendor path map by scanning the
	// build output directly.
	if (existsSync(resolve(resolvedOutdir, 'angular', 'vendor', 'server'))) {
		const { readdirSync } = await import('node:fs');
		const vendorDir = resolve(
			resolvedOutdir,
			'angular',
			'vendor',
			'server'
		);
		const vendorEntries = readdirSync(vendorDir).filter((fileName) =>
			fileName.endsWith('.js')
		);
		const angularServerVendorPaths: Record<string, string> = {};
		const { relative: pathRelative, dirname: pathDirname } =
			await import('node:path');
		for (const file of vendorEntries) {
			// angular_core.js → @angular/core, angular_common_http.js →
			// @angular/common/http. The first underscore separates the scope
			// from the package name; subsequent underscores become slashes.
			const stem = file.replace(/\.js$/, '');
			const [scope, ...rest] = stem.split('_');
			if (scope !== 'angular' || rest.length === 0) continue;
			const specifier = `@angular/${rest.join('/')}`;
			// Use a relative path so the rewritten import survives the bundle
			// being copied to a different runtime location (e.g. the
			// standalone executable extracting itself into a temp dir).
			const relPath = pathRelative(
				pathDirname(outputPath),
				resolve(vendorDir, file)
			);
			angularServerVendorPaths[specifier] = relPath.startsWith('.')
				? relPath
				: `./${relPath}`;
		}
		if (Object.keys(angularServerVendorPaths).length > 0) {
			const { rewriteImports } =
				await import('../../build/rewriteImports');
			await rewriteImports([outputPath], angularServerVendorPaths);
		}
	}

	writeProductionRuntime(buildConfig, resolvedOutdir, await compute.emit());

	if (buildConfig.mobile && mobileCapture) {
		await finalizeAbsoluteMobileCompatibilityBuild({
			buildDirectory: resolvedOutdir,
			capture: mobileCapture,
			...(configPath ? { configPath } : {}),
			mobile: buildConfig.mobile,
			producerPath: outputPath,
			projectRoot: process.cwd()
		});
	}

	const bundleDurationMs = Math.round(performance.now() - bundleStart);
	const bundleDuration = getDurationString(performance.now() - bundleStart);
	console.log(` \x1b[2m(${bundleDuration})\x1b[0m`);

	sendTelemetryEvent('start:bundle-complete', {
		durationMs: bundleDurationMs,
		entry: serverEntry
	});

	// ── Pre-render static pages (if configured) ─────────────────────
	const staticPages = withStaticLocales(buildConfig.static, buildConfig.i18n);
	if (staticPages && options.skipPrerender !== true) {
		await prerenderStaticPages(
			outputPath,
			port + 1,
			resolvedOutdir,
			staticPages,
			absoluteVersion,
			staticRouteExpander(buildConfig),
			configPath
		);
	}
	const totalDuration = performance.now() - buildStepStart;
	if (options.prepareOnly) {
		sendTelemetryEvent('prepare:complete', {
			durationMs: Math.round(totalDuration),
			entry: serverEntry
		});
		const prepared: PreparedBuild = {
			absoluteVersion,
			expandStaticRoutes: staticRouteExpander(buildConfig),
			outputPath,
			resolvedOutdir,
			staticConfig: staticPages
		};

		return prepared;
	}

	return runPreparedServer({
		absoluteVersion,
		bundleDurationMs,
		cluster: buildConfig.cluster,
		configPath,
		frameworks,
		https: buildConfig.tls !== undefined,
		outdir,
		outputPath,
		port,
		prebuilt: false,
		resolvedOutdir,
		revalidateToken: buildConfig.static?.revalidateToken,
		serverEntry,
		totalDuration
	});
};
