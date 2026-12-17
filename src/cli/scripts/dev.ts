import { isEditorTempFile } from '../../dev/editorTempFiles';
import { isAbsoluteServerEntryCopyPath } from '../../dev/serverEntryCopies';
import { changeNeedsRestart } from '../../dev/restartScope';
import { $, env } from 'bun';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import {
	createWriteStream,
	existsSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import type { DbScripts, InteractiveHandler } from '../../../types/cli';
import type { BuildConfig, MobileConfig } from '../../../types/build';
import {
	ANSI_ESCAPE_CODE,
	DEFAULT_PORT,
	MILLISECONDS_IN_A_SECOND,
	SIGINT_EXIT_CODE,
	SIGTERM_EXIT_CODE
} from '../../constants';
import { startTunnelClient } from '../../dev/tunnel/client';
import { createDevPrescan } from '../../dev/devPrescan';
import { importCostEnabled } from '../../dev/importCost/recorder';
import {
	PARENT_HANDOFF_MARKER,
	PARENT_LISTENER_ENV,
	parentListenerSupported,
	startEarlyListener,
	type EarlyListener
} from '../../dev/earlyListener';
import { formatTimestamp } from '../../utils/startupBanner';
import { bootTimelineChildEnv, markBoot } from '../../utils/bootTimeline';
import { unrefTimer } from '../../utils/unrefTimer';
import { createInteractiveHandler } from '../interactive';
import { devChildSpawnOptions } from '../devSpawn';
import { resolveDevBunExecutable } from '../patchedBun';
import { sendTelemetryEvent } from '../telemetryEvent';
import {
	acquireBuildDirectoryLock,
	deferBuildLockSignalExit,
	updateLockMetadata
} from '../../utils/buildDirectoryLock';
import {
	deregisterInstance,
	instanceLogPath,
	registerInstance,
	resolveProjectName,
	updateInstance
} from '../../utils/instanceRegistry';
import { loadConfig } from '../../utils/loadConfig';
import { ensureFileRouteModule } from '../../build/fileRoutes';
import { scanListeners } from '../../utils/portScan';
import { resolveDevPort } from '../../utils/resolveDevPort';
import { getLocalIPAddress } from '../../utils/networking';
import type { NormalizedAbsoluteMobileConfig } from '../../mobile/config';
import type {
	AbsoluteExpoDevPlatform,
	AbsoluteExpoDevSession,
	AbsoluteExpoDevState
} from '../../mobile/expoDevController';
import type {
	AbsoluteAndroidDevState,
	AbsoluteAndroidNativeLogEntry,
	AbsoluteAndroidDevProject,
	AbsoluteAndroidDevSession
} from '../../mobile/androidEmulatorController';
import type { AbsoluteMobileDoctorCheck } from '../../mobile/emulatorDoctor';
import type { AbsoluteAndroidNativeWatcher } from '../../mobile/androidNativeWatcher';
import type {
	AbsoluteIosDevSession,
	AbsoluteIosDevState,
	AbsoluteIosNativeLogEntry,
	StartAbsoluteIosDevOptions
} from '../../mobile/iosSimulatorController';
import type {
	AbsoluteIosDevelopmentProject,
	AbsoluteRemoteExpoIosDevProject,
	AbsoluteRemoteMacProfile
} from '../../mobile/remoteMacProtocol';
import type { AbsoluteIosNativeWatcher } from '../../mobile/iosNativeWatcher';
import type { AbsoluteExpoNativeWatcher } from '../../mobile/expoNativeWatcher';
import {
	COMPOSE_PATH,
	findFreePort,
	isWSLEnvironment,
	printHelp,
	printHint,
	readDbScripts,
	startDatabase,
	stopDatabase
} from '../utils';

/** The mobile toolchain (Expo, Capacitor, emulators, simulators, Remote Mac)
 *  loads only for projects whose absolute.config.ts has a `mobile` block, so
 *  a web-only `absolute dev` never evaluates a mobile module. */
const loadAbsoluteMobileDevModules = async () => {
	const [
		config,
		expoProject,
		expoDevController,
		nativeAuth,
		androidEmulatorController,
		emulatorDoctor,
		emulatorInstaller,
		androidNativeWatcher,
		iosSimulatorController,
		remoteMacProtocol,
		iosNativeWatcher,
		expoNativeWatcher
	] = await Promise.all([
		import('../../mobile/config'),
		import('../../mobile/expoProject'),
		import('../../mobile/expoDevController'),
		import('../../mobile/nativeAuth'),
		import('../../mobile/androidEmulatorController'),
		import('../../mobile/emulatorDoctor'),
		import('../../mobile/emulatorInstaller'),
		import('../../mobile/androidNativeWatcher'),
		import('../../mobile/iosSimulatorController'),
		import('../../mobile/remoteMacProtocol'),
		import('../../mobile/iosNativeWatcher'),
		import('../../mobile/expoNativeWatcher')
	]);

	return {
		absoluteExpoExecutable: expoDevController.absoluteExpoExecutable,
		createAbsoluteAndroidNativeWatcher:
			androidNativeWatcher.createAbsoluteAndroidNativeWatcher,
		createAbsoluteExpoNativeWatcher:
			expoNativeWatcher.createAbsoluteExpoNativeWatcher,
		createAbsoluteIosNativeWatcher:
			iosNativeWatcher.createAbsoluteIosNativeWatcher,
		createAbsoluteRemoteExpoIosDevProject:
			remoteMacProtocol.createAbsoluteRemoteExpoIosDevProject,
		createAbsoluteRemoteIosDevProject:
			remoteMacProtocol.createAbsoluteRemoteIosDevProject,
		detectAbsoluteMobileHost: emulatorDoctor.detectAbsoluteMobileHost,
		fixAbsoluteMobileEmulatorToolchain:
			emulatorInstaller.fixAbsoluteMobileEmulatorToolchain,
		getAbsoluteRemoteMacProfile:
			remoteMacProtocol.getAbsoluteRemoteMacProfile,
		inspectAbsoluteMobileToolchain:
			emulatorDoctor.inspectAbsoluteMobileToolchain,
		inspectAbsoluteRemoteMacLanHost:
			remoteMacProtocol.inspectAbsoluteRemoteMacLanHost,
		installAbsoluteMobileAuthEnvironment:
			nativeAuth.installAbsoluteMobileAuthEnvironment,
		normalizeAbsoluteMobileConfig: config.normalizeAbsoluteMobileConfig,
		prepareAbsoluteAndroidDevProject:
			androidEmulatorController.prepareAbsoluteAndroidDevProject,
		prepareAbsoluteIosDevProject:
			iosSimulatorController.prepareAbsoluteIosDevProject,
		repairAbsoluteAndroidDevSession:
			androidEmulatorController.repairAbsoluteAndroidDevSession,
		repairAbsoluteIosDevSession:
			iosSimulatorController.repairAbsoluteIosDevSession,
		startAbsoluteAndroidDevSession:
			androidEmulatorController.startAbsoluteAndroidDevSession,
		startAbsoluteExpoDevSession:
			expoDevController.startAbsoluteExpoDevSession,
		startAbsoluteIosDevSession:
			iosSimulatorController.startAbsoluteIosDevSession,
		startAbsoluteRemoteExpoIosDevSession:
			remoteMacProtocol.startAbsoluteRemoteExpoIosDevSession,
		startAbsoluteRemoteIosDevSession:
			remoteMacProtocol.startAbsoluteRemoteIosDevSession,
		writeAbsoluteExpoProject: expoProject.writeAbsoluteExpoProject
	};
};

type AbsoluteMobileDevModules = Awaited<
	ReturnType<typeof loadAbsoluteMobileDevModules>
>;

const cliTag = (color: string, message: string) =>
	`\x1b[2m${formatTimestamp()}\x1b[0m ${color}[cli]\x1b[0m ${color}${message}\x1b[0m`;

const androidLogColor = (level: AbsoluteAndroidNativeLogEntry['level']) => {
	if (level === 'fatal' || level === 'error') return '\x1b[31m';
	if (level === 'warn') return '\x1b[33m';
	if (level === 'debug' || level === 'verbose') return '\x1b[90m';

	return '\x1b[36m';
};

const ANDROID_LOG_LEVEL_WIDTH = 7;
const androidLogTag = (entry: AbsoluteAndroidNativeLogEntry) => {
	const color = androidLogColor(entry.level);

	return `\x1b[2m${formatTimestamp()}\x1b[0m ${color}[android]\x1b[0m ${color}${entry.level.padEnd(ANDROID_LOG_LEVEL_WIDTH)} ${entry.tag}: ${entry.message}\x1b[0m`;
};

const iosLogColor = (level: AbsoluteIosNativeLogEntry['level']) => {
	if (level === 'fault' || level === 'error') return '\x1b[31m';
	if (level === 'notice') return '\x1b[33m';
	if (level === 'debug') return '\x1b[90m';

	return '\x1b[35m';
};

const IOS_LOG_LEVEL_WIDTH = 6;
const iosLogTag = (entry: AbsoluteIosNativeLogEntry) => {
	const color = iosLogColor(entry.level);

	return `\x1b[2m${formatTimestamp()}\x1b[0m ${color}[ios]\x1b[0m ${color}${entry.level.padEnd(IOS_LOG_LEVEL_WIDTH)} ${entry.tag}: ${entry.message}\x1b[0m`;
};

const DEFAULT_PORT_RANGE = 10;
// Poll cadence while the exit monitor parks for an in-flight intentional
// restart to install the replacement child.
const RESTART_PARK_POLL_MS = 20;
const NODE_API_IMPORT_ERROR =
	'To load Node-API modules, use require() or process.dlopen instead of import.';
const sourceServerBootstrap = resolvePath(
	import.meta.dir,
	'../../dev/serverBootstrap.ts'
);
const serverBootstrap = existsSync(sourceServerBootstrap)
	? sourceServerBootstrap
	: resolvePath(import.meta.dir, '../dev/serverBootstrap.js');
const sourceImportCostPreload = resolvePath(
	import.meta.dir,
	'../../dev/importCostPreload.ts'
);
const importCostPreload = existsSync(sourceImportCostPreload)
	? sourceImportCostPreload
	: resolvePath(import.meta.dir, '../dev/importCostPreload.js');

export const formatServerBootDiagnostic = (
	output: string,
	serverEntry: string
) => {
	if (!output.includes(NODE_API_IMPORT_ERROR)) return null;

	return [
		`Server boot failed while evaluating ${serverEntry}.`,
		'Bun is trying to load a native Node-API addon from an ESM import.',
		'Load `.node` addons with require()/process.dlopen, or gate `with { type: "file" }` asset imports so they only run in compiled builds.'
	].join('\n');
};

// Written to a temp file and passed to the dev child via `bun --preload`.
// Two jobs:
//
// 1. SIGUSR2 (the `m` hotkey) dumps a DevTools-loadable heap snapshot. Works
//    for any dev server — no `.use(networking)` or build step required.
//
// 2. §1.3 — a parent-death watchdog INSIDE the child. The CLI's
//    SIGINT/SIGTERM/exit handlers and its own ppid watcher cover every
//    teardown path except one: the CLI process itself being SIGKILLed
//    (kill -9 / pkill -9 / OOM-killer / a task runner hard-stopping it). No
//    handler runs in the CLI then, the bun child is reparented to
//    init, keeps the dev port, and serves STALE code forever — edits appear
//    to "not take" no matter how many restarts. The child is the only
//    process that can notice that, so it polls its own ppid (same technique
//    the CLI uses one level up) and exits when the CLI is gone.
const DEV_CHILD_PRELOAD = `process.on('SIGUSR2', () => {
	try {
		const file = 'heap-' + process.pid + '-' + Date.now() + '.heapsnapshot';
		Bun.write(file, Bun.generateHeapSnapshot('v8'));
		console.log('[absolute] heap snapshot written: ' + file + ' (open in DevTools Memory tab)');
	} catch (error) {
		console.error('[absolute] heap snapshot failed:', error);
	}
});
const absoluteDevInitialPpid = process.ppid;
const absoluteDevParentWatch = setInterval(() => {
	if (process.ppid === absoluteDevInitialPpid) return;
	console.error('[absolute] dev CLI (pid ' + absoluteDevInitialPpid + ') is gone — shutting down so the port is not held by an orphaned server');
	process.exit(0);
}, 1000);
if (typeof absoluteDevParentWatch.unref === 'function') absoluteDevParentWatch.unref();
`;

// Strip SGR/control sequences before tee'ing the dev server's output to the
// central instance log so `absolute ps` can render the tail inside its own
// alternate-screen TUI without leaking cursor moves or clears.
const ANSI_LOG_REGEX = new RegExp(
	`${String.fromCharCode(ANSI_ESCAPE_CODE)}\\[[0-?]*[ -/]*[@-~]`,
	'g'
);

// Lightweight interactive yes/no prompt with arrow key support.
// ◆ message
//   ● Yes  ○ No    (use ←/→ arrow keys, enter to confirm)
const confirmPrompt = (message: string, defaultYes = true) => {
	const { promise, resolve: resolvePrompt } =
		Promise.withResolvers<boolean>();
	let selected = defaultYes;

	const render = () => {
		const yes = selected ? '\x1b[36m●\x1b[0m Yes' : '\x1b[2m○ Yes\x1b[0m';
		const noLabel = !selected
			? '\x1b[36m●\x1b[0m No'
			: '\x1b[2m○ No\x1b[0m';
		// Move to start, clear line, print question + options
		process.stdout.write(
			`\x1b[2K\x1b[36m◆\x1b[0m ${message}\n\x1b[2K  ${yes}  ${noLabel}\x1b[A\r`
		);
	};

	process.stdout.write('\x1b[?25l'); // hide cursor
	process.stdin.setRawMode(true);
	process.stdin.resume();
	render();

	const onData = (data: Buffer) => {
		const key = data.toString();
		if (key === '\x1b[D' || key === '\x1b[C' || key === '\t') {
			// Left/Right arrow or Tab — toggle
			selected = !selected;
			render();
		} else if (key === '\r' || key === '\n') {
			// Enter — confirm
			process.stdin.setRawMode(false);
			process.stdin.pause();
			process.stdin.removeListener('data', onData);
			const label = selected ? 'Yes' : 'No';
			process.stdout.write(
				`\x1b[2K\x1b[32m◇\x1b[0m ${message}\n\x1b[2K  \x1b[2m${label}\x1b[0m\n\x1b[?25h`
			);
			resolvePrompt(selected);
		} else if (key === '\x03') {
			// Ctrl+C — restore cursor and exit
			process.stdout.write('\x1b[?25h');
			process.stdin.setRawMode(false);
			process.exit(0);
		}
	};

	process.stdin.on('data', onData);

	return promise;
};

const setupCertWithPrompt = async (
	ensureDevCert: (hosts?: readonly string[]) => void,
	setupMkcert: (hosts?: readonly string[]) => void,
	hosts: readonly string[]
) => {
	const install = await confirmPrompt(
		'Install mkcert for trusted HTTPS? (no browser warning)'
	);

	if (install) {
		setupMkcert(hosts);
	} else {
		ensureDevCert(hosts);
	}
};

const setupHttpsCert = async (hosts: readonly string[] = []) => {
	const {
		getDevCertificateAuthorityPath,
		hasCert,
		hasMkcert,
		ensureDevCert,
		setupMkcert
	} = await import('../../dev/devCert');

	if (hasCert(hosts)) {
		ensureDevCert(hosts);

		return getDevCertificateAuthorityPath();
	}

	if (hasMkcert()) {
		ensureDevCert(hosts);

		return getDevCertificateAuthorityPath();
	}

	await setupCertWithPrompt(ensureDevCert, setupMkcert, hosts);

	return getDevCertificateAuthorityPath();
};

/** PEM material for the dev certificate, as `loadDevCert` returns it. */
type DevCertificateMaterial = {
	cert: string;
	key: string;
};

type ResolvedDevConfig = {
	port: number;
	portRange: number;
	strictPort: boolean;
	host: string;
	https: boolean;
	tunnel?: { relay: string; token: string };
};

const mobileReachableHost = (host: string) => {
	if (host !== '0.0.0.0' && host !== '::') return host;
	const address = getLocalIPAddress();
	if (address === 'localhost') {
		throw new Error(
			'No LAN address is available for the selected physical device. Connect this computer to the device network or set dev.host explicitly.'
		);
	}

	return address;
};

const ALL_INTERFACES = '0.0.0.0';

/** Resolve dev-server settings: the command line, then the environment,
 *  then the config file. `--port` and `--host` are the most explicit
 *  thing said, so they win; between the other two the environment wins,
 *  so `ABSOLUTE_PORT=4000 bun dev` is unambiguous. */
const resolveDevConfig = (
	configDev:
		| {
				port?: number;
				portRange?: number;
				strictPort?: boolean;
				host?: string;
				https?: boolean;
				tunnel?: { relay?: string; token?: string };
		  }
		| undefined,
	flags: Pick<AbsoluteDevOptions, 'host' | 'port'> = {}
): ResolvedDevConfig => {
	const relay = env.ABSOLUTE_TUNNEL_RELAY ?? configDev?.tunnel?.relay;
	const token = env.ABSOLUTE_TUNNEL_TOKEN ?? configDev?.tunnel?.token;

	return {
		host: flags.host
			? ALL_INTERFACES
			: (env.ABSOLUTE_HOST ?? configDev?.host ?? 'localhost'),
		https: env.ABSOLUTE_HTTPS === 'true' || configDev?.https === true,
		port:
			flags.port ||
			Number(env.ABSOLUTE_PORT) ||
			Number(env.PORT) ||
			configDev?.port ||
			DEFAULT_PORT,
		portRange:
			Number(env.ABSOLUTE_PORT_RANGE) ||
			configDev?.portRange ||
			DEFAULT_PORT_RANGE,
		strictPort:
			env.ABSOLUTE_STRICT_PORT === 'true' ||
			configDev?.strictPort === true,
		...(relay && token ? { tunnel: { relay, token } } : {})
	};
};

export type AbsoluteDevOptions = {
	androidDevice?: string;
	/** Build every page during the boot build (`--eager` /
	 *  `ABSOLUTE_DEV_EAGER=1`). Default: pages build on first request. */
	eager?: boolean;
	/** `--host`: listen on every interface, so other devices on the
	 *  network can reach the dev server. */
	host?: boolean;
	iosDevice?: string;
	mobile?: boolean;
	/** `--port`: the port to listen on, ahead of ABSOLUTE_PORT, PORT and
	 *  `dev.port`. */
	port?: number;
};

const androidToolchainReady = (
	checks: AbsoluteMobileDoctorCheck[],
	target: 'device' | 'emulator' = 'emulator'
) => {
	const deviceOnlyChecks = new Set([
		'android.avd',
		'android.avdmanager',
		'android.emulator',
		'android.virtualization'
	]);

	return checks.every(
		(check) =>
			check.platform !== 'android' ||
			(target === 'device' && deviceOnlyChecks.has(check.id)) ||
			(check.status !== 'fail' && check.status !== 'warn')
	);
};

const iosToolchainReady = (
	checks: AbsoluteMobileDoctorCheck[],
	target: 'device' | 'simulator' = 'simulator'
) =>
	checks.every(
		(check) =>
			check.platform !== 'ios' ||
			(target === 'device' && check.id === 'ios.runtime') ||
			(check.status !== 'fail' && check.status !== 'warn')
	);

export const dev = async (
	serverEntry: string,
	configPath?: string,
	options: AbsoluteDevOptions = {}
) => {
	let httpsEnabled = false;
	let devCertificateAuthorityPath: string | null = null;
	let resolvedDev: ResolvedDevConfig;
	let buildDirectory = resolvePath(process.cwd(), 'build');
	let mobileConfig: MobileConfig | undefined;
	let normalizedMobileConfig: NormalizedAbsoluteMobileConfig | undefined;
	let mobileDev: AbsoluteMobileDevModules | undefined;
	const requireMobileDev = () => {
		if (!mobileDev) {
			throw new TypeError(
				'Mobile development requires an absolute.config.ts mobile configuration.'
			);
		}

		return mobileDev;
	};
	let iosPhysicalServerHost: string | undefined;
	let selectedRemoteMacProfile: AbsoluteRemoteMacProfile | undefined;
	let expoDevProject:
		| {
				executable: string;
				expoProjectDirectory: string;
				mobile: NormalizedAbsoluteMobileConfig;
				platforms: AbsoluteExpoDevPlatform[];
				remoteIos?: AbsoluteRemoteExpoIosDevProject;
		  }
		| undefined;
	markBoot('dev command entered');
	// BUN-REACT-REFRESH-LEGACY: runs the dev server on AbsoluteJS's patched Bun
	// when it is installed (offering it once otherwise), because stock Bun
	// ignores reactFastRefresh on Bun.Transpiler. Remove with ../patchedBun.ts.
	const bunExecutable = await resolveDevBunExecutable();
	markBoot('dev bun runtime selected');
	let prescanConfig: BuildConfig | undefined;
	try {
		const config = await loadConfig(configPath);
		markBoot('dev config loaded');
		prescanConfig = config;
		mobileConfig = config?.mobile;
		if (mobileConfig) {
			mobileDev = await loadAbsoluteMobileDevModules();
			normalizedMobileConfig = mobileDev.normalizeAbsoluteMobileConfig(
				mobileConfig,
				process.cwd()
			);
			mobileDev.installAbsoluteMobileAuthEnvironment(
				process.cwd(),
				normalizedMobileConfig
			);
		}
		resolvedDev = resolveDevConfig(config?.dev, options);
		httpsEnabled = resolvedDev.https;
		if (config?.buildDirectory) {
			buildDirectory = resolvePath(process.cwd(), config.buildDirectory);
		}
	} catch {
		// config load failed, fall back to env-only defaults
		resolvedDev = resolveDevConfig(undefined, options);
		httpsEnabled = resolvedDev.https;
	}
	if ((options.androidDevice || options.iosDevice) && !mobileConfig) {
		throw new TypeError(
			'Physical-device development requires an absolute.config.ts mobile configuration.'
		);
	}
	if (
		(options.androidDevice ||
			(options.iosDevice &&
				requireMobileDev().detectAbsoluteMobileHost() === 'macos')) &&
		['localhost', '127.0.0.1', '::1'].includes(resolvedDev.host)
	) {
		resolvedDev.host = '0.0.0.0';
	}
	if (
		options.androidDevice &&
		mobileConfig?.platforms &&
		!mobileConfig.platforms.includes('android')
	) {
		throw new TypeError(
			'--android-device requires android in mobile.platforms.'
		);
	}
	if (
		options.iosDevice &&
		mobileConfig?.platforms &&
		!mobileConfig.platforms.includes('ios')
	) {
		throw new TypeError('--ios-device requires ios in mobile.platforms.');
	}
	if (options.iosDevice) {
		if (requireMobileDev().detectAbsoluteMobileHost() === 'macos')
			iosPhysicalServerHost = mobileReachableHost(resolvedDev.host);
		else {
			selectedRemoteMacProfile =
				await requireMobileDev().getAbsoluteRemoteMacProfile();
			if (!selectedRemoteMacProfile)
				throw new Error(
					'--ios-device requires macOS or a paired Remote Mac.'
				);
			iosPhysicalServerHost =
				await requireMobileDev().inspectAbsoluteRemoteMacLanHost(
					selectedRemoteMacProfile
				);
		}
	}
	if (httpsEnabled) {
		const certificateHosts = [
			...(normalizedMobileConfig?.engine === 'expo' &&
			!options.androidDevice &&
			normalizedMobileConfig.platforms.includes('android')
				? ['10.0.2.2']
				: []),
			...(options.androidDevice
				? [mobileReachableHost(resolvedDev.host)]
				: []),
			...(iosPhysicalServerHost ? [iosPhysicalServerHost] : [])
		];
		devCertificateAuthorityPath = await setupHttpsCert(
			certificateHosts.length > 0 ? certificateHosts : [resolvedDev.host]
		);
	}

	let androidDevProject: AbsoluteAndroidDevProject | null = null;
	let iosDevProject: AbsoluteIosDevelopmentProject | null = null;
	const mobileInteractive =
		options.mobile !== false &&
		process.env.ABSOLUTE_NO_MOBILE !== '1' &&
		process.stdin.isTTY === true &&
		process.stdout.isTTY === true;
	if (normalizedMobileConfig && mobileInteractive) {
		try {
			const normalized = normalizedMobileConfig;
			const mobile = requireMobileDev();
			if (normalized.engine === 'expo') {
				const generated = await mobile.writeAbsoluteExpoProject(
					normalized,
					{
						projectRoot: process.cwd()
					}
				);
				const dependenciesReady =
					existsSync(
						join(
							generated.path,
							'node_modules',
							'expo',
							'package.json'
						)
					) &&
					existsSync(
						join(
							generated.path,
							'node_modules',
							'expo-dev-client',
							'package.json'
						)
					);
				if (!dependenciesReady) {
					const install = await confirmPrompt(
						'Expo development dependencies are missing. Install the pinned SDK 57 development client now?'
					);
					if (!install) {
						throw new TypeError(
							'Expo target skipped. Run `absolute mobile init --yes` when ready.'
						);
					}
					const installProcess = nodeSpawn('bun', ['install'], {
						cwd: generated.path,
						stdio: 'inherit'
					});
					const installExit = await new Promise<number>((resolve) =>
						installProcess.once('exit', (code) =>
							resolve(code ?? 1)
						)
					);
					if (installExit !== 0) {
						throw new TypeError(
							`Expo dependency installation exited with status ${installExit}.`
						);
					}
				}
				const platforms: AbsoluteExpoDevPlatform[] = [];
				let remoteIos: AbsoluteRemoteExpoIosDevProject | undefined;
				if (normalized.platforms.includes('android')) {
					const target = options.androidDevice
						? 'device'
						: 'emulator';
					let ready = androidToolchainReady(
						await mobile.inspectAbsoluteMobileToolchain(),
						target
					);
					if (!ready) {
						const install = await confirmPrompt(
							'Android development is not configured. Install the tested toolchain now?'
						);
						if (install) {
							await mobile.fixAbsoluteMobileEmulatorToolchain(
								'android'
							);
							ready = androidToolchainReady(
								await mobile.inspectAbsoluteMobileToolchain(),
								target
							);
						}
					}
					if (ready) platforms.push('android');
				}
				if (normalized.platforms.includes('ios')) {
					if (mobile.detectAbsoluteMobileHost() !== 'macos') {
						const remote =
							selectedRemoteMacProfile ??
							(await mobile.getAbsoluteRemoteMacProfile());
						if (!remote) {
							console.log(
								cliTag(
									'\x1b[33m',
									'Expo iOS target skipped. Pair a Mac with `absolute mobile pair mac <name> <user@host>`.'
								)
							);
						} else {
							selectedRemoteMacProfile = remote;
							remoteIos =
								mobile.createAbsoluteRemoteExpoIosDevProject(
									normalized,
									process.cwd(),
									remote
								);
							console.log(
								cliTag(
									'\x1b[35m',
									`Using remote Mac ${remote.name} for Expo iOS development.`
								)
							);
						}
					} else {
						const target = options.iosDevice
							? 'device'
							: 'simulator';
						let ready = iosToolchainReady(
							await mobile.inspectAbsoluteMobileToolchain(),
							target
						);
						if (!ready) {
							const install = await confirmPrompt(
								'iOS development is not configured. Open the guided Xcode setup now?'
							);
							if (install) {
								await mobile.fixAbsoluteMobileEmulatorToolchain(
									'ios'
								);
								ready = iosToolchainReady(
									await mobile.inspectAbsoluteMobileToolchain(),
									target
								);
							}
						}
						if (ready) platforms.push('ios');
					}
				}
				if (platforms.length > 0 || remoteIos) {
					expoDevProject = {
						executable: await mobile.absoluteExpoExecutable(
							generated.path
						),
						expoProjectDirectory: generated.path,
						mobile: normalized,
						platforms,
						...(remoteIos ? { remoteIos } : {})
					};
					console.log(
						cliTag(
							'\x1b[35m',
							`Expo development build queued for ${[
								...platforms,
								...(remoteIos ? ['ios (Remote Mac)'] : [])
							].join(
								' + '
							)}; Metro and native launch will start with the Bun server.`
						)
					);
				}
			} else if (normalized.platforms.includes('android')) {
				const androidTarget = options.androidDevice
					? 'device'
					: 'emulator';
				let ready = androidToolchainReady(
					await mobile.inspectAbsoluteMobileToolchain(),
					androidTarget
				);
				if (!ready) {
					const install = await confirmPrompt(
						'Android development is not configured. Install the tested toolchain now?'
					);
					if (install) {
						await mobile.fixAbsoluteMobileEmulatorToolchain(
							'android'
						);
						ready = androidToolchainReady(
							await mobile.inspectAbsoluteMobileToolchain(),
							androidTarget
						);
					} else {
						console.log(
							cliTag(
								'\x1b[33m',
								'Android target skipped. Run `absolute mobile doctor android --fix` when ready.'
							)
						);
					}
				}
				if (ready) {
					const nativeDirectory = join(
						normalized.nativeProjectDirectory,
						'android'
					);
					let createNativeProject = false;
					if (!existsSync(nativeDirectory)) {
						createNativeProject = await confirmPrompt(
							'Create the managed Capacitor Android project now?'
						);
					}
					if (existsSync(nativeDirectory) || createNativeProject) {
						androidDevProject =
							await mobile.prepareAbsoluteAndroidDevProject(
								normalized,
								{
									createNativeProject,
									projectRoot: process.cwd(),
									target: androidTarget
								}
							);
					}
				}
			}
			if (
				normalized.engine === 'capacitor' &&
				normalized.platforms.includes('ios')
			) {
				if (mobile.detectAbsoluteMobileHost() !== 'macos') {
					const remote =
						selectedRemoteMacProfile ??
						(await mobile.getAbsoluteRemoteMacProfile());
					if (!remote) {
						console.log(
							cliTag(
								'\x1b[33m',
								'iOS target skipped. Pair a Mac with `absolute mobile pair mac <name> <user@host>`.'
							)
						);
					} else {
						const nativeDirectory = join(
							normalized.nativeProjectDirectory,
							'ios'
						);
						if (!existsSync(nativeDirectory)) {
							console.log(
								cliTag(
									'\x1b[33m',
									'The iOS project is missing. Run `absolute mobile init` before remote development.'
								)
							);
						} else {
							iosDevProject =
								mobile.createAbsoluteRemoteIosDevProject(
									normalized,
									process.cwd(),
									remote
								);
							console.log(
								cliTag(
									'\x1b[35m',
									`Using remote Mac ${remote.name} for iOS development.`
								)
							);
						}
					}
				} else {
					const iosTarget = options.iosDevice
						? 'device'
						: 'simulator';
					let ready = iosToolchainReady(
						await mobile.inspectAbsoluteMobileToolchain(),
						iosTarget
					);
					if (!ready) {
						const install = await confirmPrompt(
							options.iosDevice
								? 'Physical iOS development is not configured. Open the guided Xcode setup now?'
								: 'iOS simulation is not configured. Install the missing simulator runtime now?'
						);
						if (install) {
							await mobile.fixAbsoluteMobileEmulatorToolchain(
								'ios'
							);
							ready = iosToolchainReady(
								await mobile.inspectAbsoluteMobileToolchain(),
								iosTarget
							);
						} else {
							console.log(
								cliTag(
									'\x1b[33m',
									'Mobile simulator skipped. Run `absolute mobile doctor ios --fix` when ready.'
								)
							);
						}
					}
					if (ready) {
						const nativeDirectory = join(
							normalized.nativeProjectDirectory,
							'ios'
						);
						let createNativeProject = false;
						if (!existsSync(nativeDirectory)) {
							createNativeProject = await confirmPrompt(
								'Create the managed Capacitor iOS project now?'
							);
						}
						if (
							existsSync(nativeDirectory) ||
							createNativeProject
						) {
							iosDevProject =
								await mobile.prepareAbsoluteIosDevProject(
									normalized,
									{
										createNativeProject,
										projectRoot: process.cwd(),
										target: iosTarget
									}
								);
						}
					}
				}
			}
		} catch (error) {
			console.error(
				cliTag(
					'\x1b[33m',
					`Mobile emulator unavailable: ${error instanceof Error ? error.message : String(error)}`
				)
			);
		}
	}

	// §1.2 — acquire the build-directory lock as early as possible, so an
	// immediate Ctrl-C during boot still releases cleanly via the
	// process.on('exit') / SIGINT handlers registered inside acquireBuildDirectoryLock.
	// Lock metadata starts with port=null and gets filled in once the
	// port is resolved below (resolveDevPort can fail before then, but
	// the lock is already orphan-aware so a stale lock from a previous
	// run is recovered transparently).
	try {
		await acquireBuildDirectoryLock(buildDirectory, {
			port: null,
			wait: false
		});
	} catch (err) {
		console.error(
			cliTag('\x1b[31m', err instanceof Error ? err.message : String(err))
		);
		process.exit(1);
	}

	// §1.3 — Vite-style port resolution. Probe configured port first, then
	// fall through up to portRange-1 neighbors. strictPort=true keeps the
	// configured port and fails fast on conflict.
	const initialPortProbe = await resolveDevPort(resolvedDev.port, {
		host: resolvedDev.host,
		portRange: resolvedDev.portRange,
		strictPort: resolvedDev.strictPort
	}).catch((err) => {
		console.error(cliTag('\x1b[31m', String(err.message ?? err)));
		process.exit(1);
	});
	let { port } = initialPortProbe;
	if (initialPortProbe.fellBack) {
		const displayHost =
			resolvedDev.host === '0.0.0.0' ? 'localhost' : resolvedDev.host;
		const holders = (await scanListeners()).filter(
			(listener) => listener.port === resolvedDev.port
		);
		const heldBy =
			holders.length > 0
				? ` (held by ${holders
						.map(
							(holder) =>
								`pid ${holder.pid} — ${holder.command.slice(0, 60)}`
						)
						.join(', ')})`
				: '';
		console.log(
			cliTag(
				'\x1b[33m',
				`Port ${resolvedDev.port} is in use${heldBy}, trying another one... → http://${displayHost}:${port}/`
			)
		);
	}

	// §1.2 + §1.3 — record the resolved port in the lock file so a second
	// `bun dev` invocation that finds the lock held can include the port
	// in its "PID X holds port Y" error message.
	markBoot('dev port resolved');
	updateLockMetadata(buildDirectory, { port });

	// §1.3b — bind the "Building…" placeholder HERE, in the CLI, rather
	// than leaving it to the child.
	//
	// The child used to bind it a few hundred milliseconds after this
	// point, which read as a fix but was not one: the child is a single JS
	// thread, and it spends the next several seconds synchronously
	// evaluating the user's module graph, during which it cannot run the
	// placeholder's request handler. Measured on a 74-page app the socket
	// existed at 0.86s and the first byte still arrived at 4.2s. This
	// process has nothing to do but forward the child's output, so a
	// placeholder bound here answers immediately and keeps answering for
	// the whole boot.
	//
	// The hand-off to the child rides SO_REUSEPORT (`reusePort`), so the
	// two sockets overlap for the millisecond between the child's bind and
	// this one closing — there is never an instant with nothing bound, and
	// nothing a client can observe as an error. The port probe above is
	// still a plain, non-reusePort bind, so a genuinely occupied port
	// fails exactly as loudly as before (`strictPort` included), and the
	// child only sets `reusePort` when this listener actually came up.
	const parentListenerAllowed =
		env.ABSOLUTE_EARLY_LISTEN !== '0' && parentListenerSupported();
	let parentListener: EarlyListener | null = null;
	let parentListenerPort: number | null = null;
	let parentListenerTls: DevCertificateMaterial | null | undefined;
	const releaseParentListener = () => {
		const listener = parentListener;
		parentListener = null;
		parentListenerPort = null;
		if (!listener) return;
		listener.release();
		if (globalThis.__absoluteEarlyListener === listener) {
			globalThis.__absoluteEarlyListener = undefined;
		}
	};
	const loadParentListenerTls = async () => {
		if (!httpsEnabled) return null;
		try {
			const { loadDevCert } = await import('../../dev/devCert');

			return loadDevCert();
		} catch {
			return null;
		}
	};
	/** Bind (or re-bind, after a restart or a config port change) the
	 *  placeholder. Idempotent, and a no-op once it is already up on the
	 *  current port. A failed bind is not an error: the child still has
	 *  its own placeholder for exactly that case. */
	const ensureParentListener = async () => {
		if (!parentListenerAllowed) return;
		if (parentListener && parentListenerPort === port) return;
		releaseParentListener();
		parentListenerTls ??= await loadParentListenerTls();
		const listener = startEarlyListener({
			host: resolvedDev.host,
			port,
			reusePort: true,
			tls: parentListenerTls
		});
		await listener.ready;
		if (!listener.server) {
			// Something else holds the port right now (most often the
			// previous child's socket still draining). Give up silently
			// rather than retry in the background: the child's own
			// placeholder covers this, and a stray retry could bind the
			// port back out from under the real server.
			listener.release();
			globalThis.__absoluteEarlyListener = undefined;

			return;
		}
		parentListener = listener;
		parentListenerPort = port;
		markBoot('parent listener bound');
	};
	await ensureParentListener();

	// Publish this dev server to the global instance registry so `absolute ps`
	// can list/manage it from anywhere on the machine. `command` is the
	// argv needed to relaunch us on a TUI-driven restart; `frameworks` is
	// filled in once detected below.
	const instancePid = process.pid;
	const instanceLogFile = instanceLogPath(instancePid);
	const relaunchCommand = [
		process.execPath,
		process.argv[1] ?? '',
		'dev',
		serverEntry,
		...(configPath ? ['--config', configPath] : []),
		...(options.mobile === false ? ['--no-mobile'] : []),
		...(options.eager ? ['--eager'] : []),
		...(options.androidDevice
			? ['--android-device', options.androidDevice]
			: []),
		...(options.iosDevice ? ['--ios-device', options.iosDevice] : [])
	].filter((part) => part.length > 0);
	registerInstance({
		command: relaunchCommand,
		configPath: configPath ?? null,
		controllerPid: instancePid,
		cwd: process.cwd(),
		frameworks: [],
		host: resolvedDev.host,
		https: httpsEnabled,
		...(selectedRemoteMacProfile
			? { iosRemoteMac: selectedRemoteMacProfile.name }
			: {}),
		logFile: instanceLogFile,
		name: resolveProjectName(process.cwd()),
		pid: instancePid,
		port,
		ppid: process.ppid,
		source: 'dev',
		startedAt: new Date().toISOString()
	});
	const instanceLog = createWriteStream(instanceLogFile, { flags: 'w' });
	const writeInstanceLog = (text: string) => {
		try {
			instanceLog.write(text.replace(ANSI_LOG_REGEX, ''));
		} catch {
			/* stream closed during shutdown */
		}
	};

	const usesDocker = existsSync(resolvePath(COMPOSE_PATH));
	const scripts: DbScripts | null = usesDocker ? await readDbScripts() : null;

	if (scripts) await startDatabase(scripts);

	let paused = false;
	let cleaning = false;
	let interactive: InteractiveHandler | null = null;

	let serverReady = false;
	let tunnelClient: { close(): void } | null = null;
	let androidDevSession: AbsoluteAndroidDevSession | null = null;
	let androidDevStart: Promise<void> | null = null;
	let androidNativeWatcher: AbsoluteAndroidNativeWatcher | null = null;
	let iosDevSession: AbsoluteIosDevSession | null = null;
	let iosDevStart: Promise<void> | null = null;
	let iosNativeWatcher: AbsoluteIosNativeWatcher | null = null;
	let expoDevSession: AbsoluteExpoDevSession | null = null;
	let expoNativeWatcher: AbsoluteExpoNativeWatcher | null = null;
	let expoDevStart: Promise<void> | null = null;
	let expoDevState: AbsoluteExpoDevState | 'waiting-for-server' =
		'waiting-for-server';
	const expoDevAbort = new AbortController();
	const expoMetroPort = expoDevProject ? await findFreePort() : undefined;
	const androidPhaseTimings: Record<string, number> = {};
	let androidDevState: AbsoluteAndroidDevState | 'waiting-for-server' =
		'waiting-for-server';
	const androidDevAbort = new AbortController();
	const printNativeOutput = (output: string) => {
		interactive?.clearPrompt();
		console.log(output);
		writeInstanceLog(`${output}\n`);
		interactive?.showPrompt();
	};
	const publishAndroidReady = (
		session: AbsoluteAndroidDevSession,
		androidProject: AbsoluteAndroidDevProject
	) => {
		sendTelemetryEvent('mobile:android-dev-ready', {
			cacheHit: session.nativeCacheHit,
			host: androidProject.host,
			platform: 'android',
			provider: 'capacitor',
			startedEmulator: session.startedEmulator,
			target: options.androidDevice ? 'device' : 'emulator',
			timings: session.timings
		});
		if (session.timings.building === undefined) return;
		sendTelemetryEvent('mobile:native-build', {
			buildMs: session.timings.building,
			host: androidProject.host,
			installMs: session.timings.installing,
			platform: 'android',
			provider: 'capacitor',
			success: true
		});
	};
	const openAndroidDevSession = (androidProject: AbsoluteAndroidDevProject) =>
		requireMobileDev().startAbsoluteAndroidDevSession({
			certificateAuthorityPath: devCertificateAuthorityPath ?? undefined,
			deviceSerial: options.androidDevice,
			https: httpsEnabled,
			port,
			project: androidProject,
			serverHost: options.androidDevice
				? mobileReachableHost(resolvedDev.host)
				: 'localhost',
			signal: androidDevAbort.signal,
			log: (message) => printNativeOutput(cliTag('\x1b[36m', message)),
			nativeLog: (entry) => printNativeOutput(androidLogTag(entry)),
			onPhaseTiming: ({ durationMs, phase }) => {
				androidPhaseTimings[phase] =
					(androidPhaseTimings[phase] ?? 0) + durationMs;
			},
			onStateChange: (state) => {
				androidDevState = state;
				if (state === 'ready' || state === 'closed') return;
				printNativeOutput(
					cliTag('\x1b[36m', `Android emulator: ${state}.`)
				);
			}
		});
	const ensureAndroidNativeWatcher = async (
		androidProject: AbsoluteAndroidDevProject
	) => {
		if (androidNativeWatcher) return;
		const mobile = requireMobileDev();
		androidNativeWatcher = await mobile.createAbsoluteAndroidNativeWatcher({
			project: androidProject,
			signal: androidDevAbort.signal,
			onChange: async (change) => {
				if (cleaning) return;
				printNativeOutput(
					cliTag(
						'\x1b[36m',
						`Android native inputs changed (${change.paths.length} path${change.paths.length === 1 ? '' : 's'}); syncing and rebuilding…`
					)
				);
				const current = androidDevSession;
				androidDevSession = null;
				// A failed rebuild closes its projection before throwing. The next
				// native edit opens a fresh session instead of wedging `bun dev`.
				const replacement = current
					? await current.rebuild()
					: await openAndroidDevSession(androidProject);
				if (cleaning) {
					await replacement.close();

					return;
				}
				androidDevSession = replacement;
				publishAndroidReady(replacement, androidProject);
				sendTelemetryEvent('mobile:native-rebuild', {
					cacheHit: replacement.nativeCacheHit,
					host: androidProject.host,
					platform: 'android',
					provider: 'capacitor',
					rootInputChanged: change.rootInputChanged,
					success: true,
					timings: replacement.timings
				});
			},
			onError: (error) => {
				androidDevState = 'failed';
				printNativeOutput(
					cliTag(
						'\x1b[31m',
						`Android native rebuild failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
				sendTelemetryEvent('mobile:native-rebuild', {
					host: androidProject.host,
					platform: 'android',
					provider: 'capacitor',
					success: false
				});
			}
		});
	};
	const startAndroidDev = () => {
		const androidProject = androidDevProject;
		if (!androidProject || androidDevStart || androidDevSession) return;
		androidDevStart = openAndroidDevSession(androidProject)
			.then(async (session) => {
				if (cleaning) {
					await session.close();
				} else {
					androidDevSession = session;
					publishAndroidReady(session, androidProject);
					await ensureAndroidNativeWatcher(androidProject);
				}
			})
			.catch((error) => {
				androidDevState = 'failed';
				if (
					cleaning &&
					error instanceof Error &&
					error.name === 'AbortError'
				) {
					return;
				}
				sendTelemetryEvent('mobile:android-dev-failed', {
					host: androidProject.host,
					phase: androidDevState,
					platform: 'android',
					provider: 'capacitor',
					timings: androidPhaseTimings
				});
				console.error(
					cliTag(
						'\x1b[31m',
						`Android emulator failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			})
			.finally(() => {
				androidDevStart = null;
			});
	};
	const iosPhaseTimings: Record<string, number> = {};
	let iosDevState: AbsoluteIosDevState | 'waiting-for-server' =
		'waiting-for-server';
	const iosDevAbort = new AbortController();
	const iosTelemetryHost = (project: AbsoluteIosDevelopmentProject) =>
		project.remote ? 'remote-macos' : 'macos';
	const publishIosReady = (
		session: AbsoluteIosDevSession,
		project: AbsoluteIosDevelopmentProject
	) => {
		sendTelemetryEvent('mobile:ios-dev-ready', {
			cacheHit: session.nativeCacheHit,
			host: iosTelemetryHost(project),
			platform: 'ios',
			provider: 'capacitor',
			startedSimulator: session.startedSimulator,
			target: session.targetKind,
			timings: session.timings
		});
		if (session.timings.building === undefined) return;
		sendTelemetryEvent('mobile:native-build', {
			buildMs: session.timings.building,
			host: iosTelemetryHost(project),
			installMs: session.timings.installing,
			platform: 'ios',
			provider: 'capacitor',
			success: true,
			target: session.targetKind
		});
	};
	const openIosDevSession = (iosProject: AbsoluteIosDevelopmentProject) => {
		const mobile = requireMobileDev();
		const sessionOptions: Omit<StartAbsoluteIosDevOptions, 'project'> = {
			certificateAuthorityPath: devCertificateAuthorityPath ?? undefined,
			deviceIdentifier: options.iosDevice,
			https: httpsEnabled,
			port,
			serverHost: iosPhysicalServerHost,
			signal: iosDevAbort.signal,
			log: (message: string) =>
				printNativeOutput(cliTag('\x1b[35m', message)),
			nativeLog: (entry: AbsoluteIosNativeLogEntry) =>
				printNativeOutput(iosLogTag(entry)),
			onPhaseTiming: ({
				durationMs,
				phase
			}: {
				durationMs: number;
				phase: AbsoluteIosDevState;
			}) => {
				iosPhaseTimings[phase] =
					(iosPhaseTimings[phase] ?? 0) + durationMs;
			},
			onStateChange: (state: AbsoluteIosDevState) => {
				iosDevState = state;
				if (state === 'ready' || state === 'closed') return;
				printNativeOutput(
					cliTag(
						'\x1b[35m',
						`iOS ${options.iosDevice ? 'device' : 'simulator'}: ${state}.`
					)
				);
			}
		};
		if (iosProject.remote)
			return mobile.startAbsoluteRemoteIosDevSession({
				...sessionOptions,
				project: iosProject
			});

		return mobile.startAbsoluteIosDevSession({
			...sessionOptions,
			project: iosProject
		});
	};
	const ensureIosNativeWatcher = async (
		iosProject: AbsoluteIosDevelopmentProject
	) => {
		if (iosNativeWatcher) return;
		const mobile = requireMobileDev();
		iosNativeWatcher = await mobile.createAbsoluteIosNativeWatcher({
			project: iosProject,
			signal: iosDevAbort.signal,
			onChange: async (change) => {
				if (cleaning) return;
				printNativeOutput(
					cliTag(
						'\x1b[35m',
						`iOS native inputs changed (${change.paths.length} path${change.paths.length === 1 ? '' : 's'}); syncing and rebuilding…`
					)
				);
				const current = iosDevSession;
				iosDevSession = null;
				const replacement = current
					? await current.rebuild()
					: await openIosDevSession(iosProject);
				if (cleaning) {
					await replacement.close();

					return;
				}
				iosDevSession = replacement;
				publishIosReady(replacement, iosProject);
				sendTelemetryEvent('mobile:native-rebuild', {
					cacheHit: replacement.nativeCacheHit,
					host: iosTelemetryHost(iosProject),
					platform: 'ios',
					provider: 'capacitor',
					rootInputChanged: change.rootInputChanged,
					success: true,
					target: replacement.targetKind,
					timings: replacement.timings
				});
			},
			onError: (error) => {
				iosDevState = 'failed';
				printNativeOutput(
					cliTag(
						'\x1b[31m',
						`iOS native rebuild failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
				sendTelemetryEvent('mobile:native-rebuild', {
					host: iosTelemetryHost(iosProject),
					platform: 'ios',
					provider: 'capacitor',
					success: false,
					target: options.iosDevice ? 'device' : 'simulator'
				});
			}
		});
	};
	const startIosDev = () => {
		const iosProject = iosDevProject;
		if (!iosProject || iosDevStart || iosDevSession) return;
		iosDevStart = openIosDevSession(iosProject)
			.then(async (session) => {
				if (cleaning) {
					await session.close();

					return undefined;
				}
				iosDevSession = session;
				publishIosReady(session, iosProject);
				await ensureIosNativeWatcher(iosProject);

				return undefined;
			})
			.catch((error) => {
				iosDevState = 'failed';
				if (
					cleaning &&
					error instanceof Error &&
					error.name === 'AbortError'
				)
					return;
				sendTelemetryEvent('mobile:ios-dev-failed', {
					host: iosTelemetryHost(iosProject),
					phase: iosDevState,
					platform: 'ios',
					provider: 'capacitor',
					target: options.iosDevice ? 'device' : 'simulator',
					timings: iosPhaseTimings
				});
				console.error(
					cliTag(
						'\x1b[31m',
						`iOS ${options.iosDevice ? 'device' : 'simulator'} failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			})
			.finally(() => {
				iosDevStart = null;
			});
	};
	const absoluteDevOrigin = (host: string) => {
		const url = new URL(`${httpsEnabled ? 'https' : 'http'}://localhost`);
		url.hostname = host;
		url.port = String(port);

		return url.origin;
	};
	const expoTelemetryPlatform = (phase: AbsoluteExpoDevState) => {
		if (phase.endsWith('android')) return 'android';
		if (phase.endsWith('ios') || phase === 'enrolling-trust') return 'ios';

		return 'shared';
	};
	const ensureExpoNativeWatcher = async (
		project: NonNullable<typeof expoDevProject>
	) => {
		if (expoNativeWatcher) return;
		const mobile = requireMobileDev();
		expoNativeWatcher = await mobile.createAbsoluteExpoNativeWatcher({
			expoProjectDirectory: project.expoProjectDirectory,
			projectRoot: process.cwd(),
			signal: expoDevAbort.signal,
			onChange: async (change) => {
				if (cleaning) return;
				const startedAt = performance.now();
				printNativeOutput(
					cliTag(
						'\x1b[35m',
						`Expo native inputs changed (${change.paths.length} path${change.paths.length === 1 ? '' : 's'}); regenerating and rebuilding…`
					)
				);
				const current = expoDevSession;
				if (!current) return;
				if (change.rootInputChanged)
					await mobile.writeAbsoluteExpoProject(project.mobile, {
						projectRoot: process.cwd()
					});
				const replacement = await current.rebuild();
				if (cleaning) return;
				expoDevSession = replacement;
				expoDevState = 'ready';
				const durationMs = performance.now() - startedAt;
				sendTelemetryEvent('mobile:native-rebuild', {
					durationMs: Math.round(durationMs),
					host: mobile.detectAbsoluteMobileHost(),
					platforms: replacement.platforms,
					provider: 'expo',
					rootInputChanged: change.rootInputChanged,
					success: true,
					timings: replacement.timings
				});
				printNativeOutput(
					cliTag(
						'\x1b[35m',
						`Expo native rebuild completed in ${Math.round(durationMs)}ms; Metro stayed live on ${replacement.metroPort}.`
					)
				);
			},
			onError: (error) => {
				expoDevState = 'failed';
				sendTelemetryEvent('mobile:native-rebuild', {
					host: mobile.detectAbsoluteMobileHost(),
					platforms: project.platforms,
					provider: 'expo',
					success: false
				});
				printNativeOutput(
					cliTag(
						'\x1b[31m',
						`Expo native rebuild failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			}
		});
	};
	const startExpoDev = () => {
		const project = expoDevProject;
		if (
			!project ||
			expoMetroPort === undefined ||
			expoDevStart ||
			expoDevSession
		) {
			return;
		}
		const mobile = requireMobileDev();
		const androidHost = options.androidDevice
			? mobileReachableHost(resolvedDev.host)
			: '10.0.2.2';
		const iosHost = options.iosDevice
			? (iosPhysicalServerHost ?? mobileReachableHost(resolvedDev.host))
			: 'localhost';
		const androidOrigin = project.platforms.includes('android')
			? absoluteDevOrigin(androidHost)
			: undefined;
		const iosOrigin =
			project.platforms.includes('ios') || project.remoteIos
				? absoluteDevOrigin(iosHost)
				: undefined;
		let metroSession: AbsoluteExpoDevSession | undefined;
		let localNativeSession: AbsoluteExpoDevSession | undefined;
		let remoteSession: AbsoluteExpoDevSession | undefined;
		const metroStart = mobile
			.startAbsoluteExpoDevSession({
				androidOrigin,
				certificateAuthorityPath:
					devCertificateAuthorityPath ?? undefined,
				config: project.mobile,
				executable: project.executable,
				iosOrigin,
				metroPort: expoMetroPort,
				platforms: [],
				signal: expoDevAbort.signal,
				log: (message) =>
					printNativeOutput(cliTag('\x1b[35m', `Expo ${message}`)),
				onPhaseTiming: ({ durationMs, phase, reason, retryCount }) => {
					sendTelemetryEvent('mobile:expo-dev-phase', {
						durationMs: Math.round(durationMs),
						host: mobile.detectAbsoluteMobileHost(),
						phase,
						platform: expoTelemetryPlatform(phase),
						provider: 'expo',
						reason,
						retryCount
					});
				},
				onStateChange: (state) => {
					if (state === 'ready' || state === 'closed') return;
					expoDevState = state;
					printNativeOutput(
						cliTag('\x1b[35m', `Expo development: ${state}.`)
					);
				}
			})
			.then((session) => {
				metroSession = session;

				return session;
			});
		const localNativeStart = metroStart.then(async (metro) => {
			if (project.platforms.length === 0) return undefined;
			const session = await mobile.startAbsoluteExpoDevSession({
				androidDevice: options.androidDevice,
				androidOrigin,
				certificateAuthorityPath:
					devCertificateAuthorityPath ?? undefined,
				config: project.mobile,
				executable: project.executable,
				iosDevice: options.iosDevice,
				iosOrigin,
				metro: 'external',
				metroPort: metro.metroPort,
				platforms: project.platforms,
				signal: expoDevAbort.signal,
				log: (message) =>
					printNativeOutput(cliTag('\x1b[35m', `Expo ${message}`)),
				onPhaseTiming: ({ durationMs, phase, reason, retryCount }) => {
					sendTelemetryEvent('mobile:expo-dev-phase', {
						durationMs: Math.round(durationMs),
						host: mobile.detectAbsoluteMobileHost(),
						phase,
						platform: expoTelemetryPlatform(phase),
						provider: 'expo',
						reason,
						retryCount
					});
				},
				onStateChange: (state) => {
					if (state === 'ready' || state === 'closed') return;
					expoDevState = state;
					printNativeOutput(
						cliTag('\x1b[35m', `Expo development: ${state}.`)
					);
				}
			});
			localNativeSession = session;

			return session;
		});
		const remoteIosProject = project.remoteIos;
		const remoteStart = remoteIosProject
			? metroStart.then(async (metro) => {
					const session =
						await mobile.startAbsoluteRemoteExpoIosDevSession({
							certificateAuthorityPath:
								devCertificateAuthorityPath ?? undefined,
							deviceIdentifier: options.iosDevice,
							https: httpsEnabled,
							metroPort: metro.metroPort,
							port,
							project: remoteIosProject,
							serverHost: options.iosDevice
								? iosPhysicalServerHost
								: undefined,
							signal: expoDevAbort.signal,
							log: (message) =>
								printNativeOutput(
									cliTag(
										'\x1b[35m',
										`Expo [remote-ios] ${message}`
									)
								),
							onPhaseTiming: ({
								durationMs,
								phase,
								reason,
								retryCount
							}) => {
								sendTelemetryEvent('mobile:expo-dev-phase', {
									durationMs: Math.round(durationMs),
									host: 'remote-macos',
									phase,
									platform: expoTelemetryPlatform(phase),
									provider: 'expo',
									reason,
									retryCount
								});
							},
							onStateChange: (state) => {
								if (state === 'ready' || state === 'closed')
									return;
								expoDevState = state;
								printNativeOutput(
									cliTag(
										'\x1b[35m',
										`Expo Remote Mac iOS: ${state}.`
									)
								);
							}
						});
					remoteSession = session;

					return session;
				})
			: Promise.resolve(undefined);
		expoDevStart = Promise.all([metroStart, localNativeStart, remoteStart])
			.then(async ([metro, localNative, remote]) => {
				const session: AbsoluteExpoDevSession = {
					metroPort: metro.metroPort,
					platforms: [
						...new Set<AbsoluteExpoDevPlatform>([
							...(localNative?.platforms ?? []),
							...(remote?.platforms ?? [])
						])
					],
					timings: {
						...metro.timings,
						...localNative?.timings,
						...remote?.timings
					},
					close: async () => {
						await Promise.all([
							metro.close(),
							localNative?.close(),
							remote?.close()
						]);
					},
					rebuild: async () => {
						const [, nextLocal, nextRemote] = await Promise.all([
							metro.rebuild(),
							localNative?.rebuild(),
							remote?.rebuild()
						]);
						session.timings = {
							...metro.timings,
							...nextLocal?.timings,
							...nextRemote?.timings
						};

						return session;
					}
				};
				if (cleaning) {
					await session.close();
				} else {
					expoDevSession = session;
					expoDevState = 'ready';
					await ensureExpoNativeWatcher(project);
					sendTelemetryEvent('mobile:expo-dev-ready', {
						metroPort: session.metroPort,
						platforms: session.platforms,
						provider: 'expo',
						remoteIos: project.remoteIos !== undefined,
						timings: session.timings
					});
					printNativeOutput(
						cliTag(
							'\x1b[35m',
							`Expo ${session.platforms.join(' + ')} connected; native Fast Refresh uses Metro on ${session.metroPort}, and AbsoluteJS pages use HMR on ${port}.`
						)
					);
				}
			})
			.catch((error) => {
				expoDevAbort.abort();
				void Promise.all([
					metroSession?.close().catch(() => undefined),
					localNativeSession?.close().catch(() => undefined),
					remoteSession?.close().catch(() => undefined)
				]);
				expoDevState = 'failed';
				if (
					cleaning &&
					error instanceof Error &&
					error.name === 'AbortError'
				) {
					return;
				}
				sendTelemetryEvent('mobile:expo-dev-failed', {
					phase: expoDevState,
					platforms: [
						...project.platforms,
						...(project.remoteIos ? ['ios'] : [])
					],
					provider: 'expo'
				});
				console.error(
					cliTag(
						'\x1b[31m',
						`Expo development failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			})
			.finally(() => {
				expoDevStart = null;
			});
	};

	// Once the dev server is up, dial the reverse-tunnel relay (if configured)
	// so public webhooks reach this machine. Started once; survives HMR.
	const startTunnelIfConfigured = () => {
		if (tunnelClient || !resolvedDev.tunnel) return;
		tunnelClient = startTunnelClient({
			localOrigin: `http://localhost:${port}`,
			relayUrl: resolvedDev.tunnel.relay,
			token: resolvedDev.tunnel.token,
			onReady: (publicUrl) =>
				process.stdout.write(
					`  \x1b[32m➜\x1b[0m  \x1b[1mPublic:\x1b[0m  ${publicUrl}/\n`
				)
		});
	};

	const checkServerReady = (value: Buffer) => {
		const chunk = value.toString();
		if (!chunk.includes('Local:')) return;
		serverReady = true;
		// The child normally releases the placeholder over its hand-off
		// pipe, well before this. This covers an entry that binds the port
		// without going through `Bun.serve` on the patched global.
		releaseParentListener();
		startTunnelIfConfigured();
		startAndroidDev();
		startIosDev();
		startExpoDev();
		interactive?.showPrompt();
	};

	// Buffered scanner for the `[abs:restart] <path>` marker the dev
	// server emits to stdout when its file watcher observes a change
	// to a file that no HMR pipeline recognized — typically a config
	// file the framework / Bun / TS / tooling reads once at startup
	// (`.env`, `tsconfig.json`, `tailwind.config.ts`, etc.). The
	// parent CLI doesn't try to enumerate those files itself: the dev
	// server already classifies file paths via `detectFramework` and
	// owns the dep graph, so it's the authoritative source for "this
	// file isn't HMR-tracked, restart the process."
	const RESTART_MARKER = '[abs:restart]';
	const ANSI_ESCAPE = String.fromCharCode(27);
	const ANSI_COLOR_SEQUENCE_RE = new RegExp(`${ANSI_ESCAPE}\\[[0-9;]*m`, 'g');
	let restartScanBuffer = '';
	const handleChunk = (value: Buffer) => {
		const text = value.toString('utf8');
		restartScanBuffer += text;
		// Scan and consume complete lines so partial chunks across
		// stream boundaries don't drop or duplicate detections.
		let newlineIdx: number;
		while ((newlineIdx = restartScanBuffer.indexOf('\n')) !== -1) {
			const line = restartScanBuffer.slice(0, newlineIdx);
			restartScanBuffer = restartScanBuffer.slice(newlineIdx + 1);
			const markerIdx = line.indexOf(RESTART_MARKER);
			if (markerIdx === -1) continue;
			const path = line
				.slice(markerIdx + RESTART_MARKER.length)
				.replace(ANSI_COLOR_SEQUENCE_RE, '')
				.trim();
			scheduleServerRestart(path);
		}
		// Cap buffer so a stream of marker-less output never grows
		// unbounded between newlines.
		if (restartScanBuffer.length > 4096) {
			restartScanBuffer = restartScanBuffer.slice(-2048);
		}
		if (!serverReady) {
			checkServerReady(value);

			return;
		}
		interactive?.showPrompt();
	};

	/** §1.3 — Spawn the bun child in its own process group so that
	 *  on parent exit we can `kill(-childPgid, SIGTERM)` and cascade to
	 *  the entire subtree. Bun.spawn doesn't expose detached/process-group
	 *  knobs, so this one spawn uses node:child_process for portability
	 *  across Linux/macOS/Windows. */
	// Re-resolve dev-config keys that the spawned child consumes, so an
	// `absolute.config.ts` edit propagates without manually restarting
	// the dev CLI. Currently covers `dev.port` (and the host/portRange/
	// strictPort knobs that feed it). `buildDirectory` is intentionally
	// NOT swapped in-place — the parent CLI holds a directory lock at
	// startup, and silently switching path mid-session leaves the old
	// lock orphaned and old artifacts at the abandoned path. Detect and
	// warn instead.
	let lastBuildDirectoryWarned: string | undefined;
	const refreshDevConfigForSpawn = async () => {
		// Bust the module cache so subsequent spawns re-read the latest
		// config from disk. `loadConfig` uses `import()` which Bun caches
		// by resolved URL; without a cache-busting query param we'd see
		// the same in-memory module on every spawn and silently ignore
		// the user's edit.
		const cfgPath = resolvePath(
			configPath ?? process.env.ABSOLUTE_CONFIG ?? 'absolute.config.ts'
		);
		let cfg: Awaited<ReturnType<typeof loadConfig>>;
		try {
			const mod = await import(`${cfgPath}?t=${Date.now()}`);
			const raw = mod.default ?? mod.config;
			if (!raw || typeof raw !== 'object') return;
			cfg = raw;
		} catch {
			return;
		}
		// File routes: the server entry imports the route module, so it has to
		// exist before the dev child imports the entry.
		ensureFileRouteModule(cfg);
		const refreshedDevConfig = resolveDevConfig(cfg?.dev, options);
		if (
			options.androidDevice &&
			['localhost', '127.0.0.1', '::1'].includes(refreshedDevConfig.host)
		) {
			refreshedDevConfig.host = '0.0.0.0';
		}
		const desiredBuildDir = cfg?.buildDirectory
			? resolvePath(process.cwd(), cfg.buildDirectory)
			: resolvePath(process.cwd(), 'build');
		if (
			desiredBuildDir !== buildDirectory &&
			desiredBuildDir !== lastBuildDirectoryWarned
		) {
			lastBuildDirectoryWarned = desiredBuildDir;
			console.log(
				cliTag(
					'\x1b[33m',
					`buildDirectory changed in config (${buildDirectory} → ${desiredBuildDir}) — restart \`absolute dev\` to apply (the parent CLI holds a directory lock at the original path).`
				)
			);
		}
		if (
			refreshedDevConfig.port !== resolvedDev.port ||
			refreshedDevConfig.host !== resolvedDev.host ||
			refreshedDevConfig.portRange !== resolvedDev.portRange ||
			refreshedDevConfig.strictPort !== resolvedDev.strictPort
		) {
			const probe = await resolveDevPort(refreshedDevConfig.port, {
				host: refreshedDevConfig.host,
				portRange: refreshedDevConfig.portRange,
				strictPort: refreshedDevConfig.strictPort
			}).catch((err) => {
				console.error(cliTag('\x1b[31m', String(err.message ?? err)));

				return undefined;
			});
			if (probe && probe.port !== port) {
				const { port: nextPort } = probe;
				const { host } = refreshedDevConfig;
				const displayHost = host === '0.0.0.0' ? 'localhost' : host;
				console.log(
					cliTag(
						'\x1b[36m',
						`Port changed in config — switching to http://${displayHost}:${nextPort}/`
					)
				);
				port = nextPort;
				updateLockMetadata(buildDirectory, { port });
				updateInstance(instancePid, { port });
			}
			resolvedDev = refreshedDevConfig;
		}
	};

	// Re-read .env files on every spawn so a `.env` edit propagates
	// to the child without manually restarting the dev CLI. The parent
	// CLI's `process.env` was frozen at parent-startup time, so passing
	// `...process.env` to the child carries stale values; bun's child
	// then refuses to override (since the keys are already set in env).
	// Re-parsing the dotenv files on each spawn and overlaying *on top of*
	// `process.env` gives the latest values without losing inherited
	// system env (PATH, HOME, etc.).
	const readDotenvFiles = () => {
		const merged: Record<string, string> = {};
		// Load order matches Bun's: .env, .env.development, .env.local
		// (later wins). Skip files that don't exist.
		const candidates = ['.env', '.env.development', '.env.local'];
		for (const name of candidates) {
			let text: string;
			try {
				text = readFileSync(resolvePath(process.cwd(), name), 'utf8');
			} catch {
				continue;
			}
			for (const rawLine of text.split('\n')) {
				const line = rawLine.trim();
				if (!line || line.startsWith('#')) continue;
				const equalsIndex = line.indexOf('=');
				if (equalsIndex === -1) continue;
				const key = line.slice(0, equalsIndex).trim();
				let val = line.slice(equalsIndex + 1).trim();
				// Strip surrounding quotes if present.
				if (
					(val.startsWith('"') && val.endsWith('"')) ||
					(val.startsWith("'") && val.endsWith("'"))
				) {
					val = val.slice(1, -1);
				}
				merged[key] = val;
			}
		}

		return merged;
	};

	// Best-effort: write the dev-child preload (heap-snapshot hotkey + the
	// orphan watchdog) to a temp file. If it can't be written, the `m` hotkey
	// is disabled and orphan protection falls back to the CLI-side handlers
	// (never sends a stray signal that could terminate a server with no
	// handler).
	const heapPreloadPath = join(tmpdir(), `absolute-heap-${process.pid}.ts`);
	let heapSnapshotEnabled = false;
	try {
		writeFileSync(heapPreloadPath, DEV_CHILD_PRELOAD);
		heapSnapshotEnabled = true;
	} catch {
		heapSnapshotEnabled = false;
	}

	const removeHeapPreload = () => {
		if (!heapSnapshotEnabled) return;

		try {
			rmSync(heapPreloadPath, { force: true });
		} catch {
			/* temp file already gone */
		}
	};

	// One pre-scan per CLI process, for the first child only: the payload
	// describes the tree as it was at spawn time, and a respawn happens
	// after edits the parent has not re-scanned.
	let prescan = prescanConfig ? createDevPrescan(prescanConfig) : null;

	// Bumped on every spawn so a late `data` event from a replaced child's
	// hand-off pipe cannot close the placeholder the replacement is still
	// waiting to hand over from.
	let spawnGeneration = 0;
	const spawnServer = async () => {
		spawnGeneration += 1;
		const generation = spawnGeneration;
		await refreshDevConfigForSpawn();
		// Restarts and crash respawns come through here too, so this is
		// also where the placeholder comes back after the previous child
		// let go of the port.
		await ensureParentListener();
		markBoot('dev child spawn requested');
		const prescanForSpawn = prescan;
		prescan = null;
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			...readDotenvFiles(),
			// The app's server modules load before `prepare()` names it: an
			// imported image needs it to land where it is served
			// (build/assetUrlPlugin.ts).
			ABSOLUTE_BUILD_DIR: buildDirectory,
			ABSOLUTE_HOST: resolvedDev.host,
			// The parent CLI owns this server's registry entry, so the
			// child's runtime (networking plugin) must not self-register.
			ABSOLUTE_INSTANCE_MANAGED: '1',
			ABSOLUTE_PORT: String(port),
			ABSOLUTE_SERVER_ENTRY: resolvePath(serverEntry),
			// Only set when the placeholder is actually up here, so
			// a failed parent bind falls straight back to the
			// child's own placeholder and its plain (loud) listen.
			...(parentListener ? { [PARENT_LISTENER_ENV]: '1' } : {}),
			...bootTimelineChildEnv(),
			...(prescanForSpawn
				? { ABSOLUTE_DEV_PRESCAN: prescanForSpawn.path }
				: {}),
			...(options.eager ? { ABSOLUTE_DEV_EAGER: '1' } : {}),
			// The child's stdout is a pipe by construction (this
			// process prefixes and forwards it), so nothing over
			// there can tell whether a human is watching. Only this
			// process can. Interactive-only diagnostics in the child
			// (the import-cost hint) gate on this.
			...(process.stdout.isTTY === true ? { ABSOLUTE_DEV_TTY: '1' } : {}),
			...(mobileConfig ? { ABSOLUTE_MOBILE_PREVIEW: '1' } : {}),
			FORCE_COLOR: '1',
			NODE_ENV: 'development',
			PORT: String(port),
			...(configPath ? { ABSOLUTE_CONFIG: configPath } : {}),
			...(httpsEnabled ? { ABSOLUTE_HTTPS: 'true' } : {})
		};
		const proc = nodeSpawn(
			bunExecutable,
			[
				'--no-clear-screen',
				...(heapSnapshotEnabled ? ['--preload', heapPreloadPath] : []),
				// Off by default. With the flag on, this preload registers the
				// module-evaluation recorder behind `absolute dev`'s import
				// cost report (docs/DEV_PERFORMANCE.md); with it off no extra
				// argument is passed and the child is spawned exactly as
				// before.
				...(importCostEnabled()
					? ['--preload', importCostPreload]
					: []),
				serverBootstrap
			],
			{
				...devChildSpawnOptions(process.cwd(), childEnv)
				// fd 3 is the child's hand-off pipe (see below). Keeping it
				// off stdout matters: the marker must never reach the
				// developer's terminal or the instance log, and stdout
				// chunks coalesce in ways that make stripping one line out
				// of the forwarded stream unreliable.
			}
		);

		// Started after the spawn so the scan can never delay the child.
		prescanForSpawn?.start();

		// The child writes `absolute:listening <port>` here the instant the
		// real server is bound — the cue to close this process's
		// placeholder. Both sockets are `reusePort`, so the overlap costs
		// nothing and no connection is refused in between.
		const [, , , handoffPipe] = proc.stdio;
		if (handoffPipe && 'on' in handoffPipe) {
			handoffPipe.on('data', (chunk: Buffer) => {
				if (generation !== spawnGeneration) return;
				if (!chunk.toString().includes(PARENT_HANDOFF_MARKER)) return;
				releaseParentListener();
			});
			handoffPipe.on('error', () => {
				/* the child died; the exit monitor handles it */
			});
		}

		let printedBootDiagnostic = false;
		const forward = (
			source: NodeJS.ReadableStream | null,
			dest: NodeJS.WriteStream,
			sourceName: 'stdout' | 'stderr'
		) => {
			if (!source) return;
			source.on('data', (chunk: Buffer) => {
				if (serverReady) interactive?.clearPrompt();
				dest.write(chunk);
				writeInstanceLog(chunk.toString());
				handleChunk(chunk);
				if (sourceName === 'stderr' && !printedBootDiagnostic) {
					const diagnostic = formatServerBootDiagnostic(
						chunk.toString(),
						serverEntry
					);
					if (diagnostic) {
						printedBootDiagnostic = true;
						const formatted = cliTag('\x1b[33m', diagnostic);
						process.stderr.write(`${formatted}\n`);
						writeInstanceLog(`${formatted}\n`);
					}
				}
			});
		};
		forward(proc.stdout, process.stdout, 'stdout');
		forward(proc.stderr, process.stderr, 'stderr');

		return proc;
	};

	let serverProcess: ChildProcess = await spawnServer();
	const sessionStart = Date.now();

	// Restart the bun child when something it reads once at boot changes:
	// project-root config (`.env`, `tsconfig.json`, `package.json`,
	// `bun.lock`, …), or when an in-place reload reports `[abs:restart]`
	// because it could not apply an edit. Server source edits never land
	// here: the child applies them in place, statement by statement
	// (docs/BACKEND_HMR.md), and the child is not run under `bun --hot`.
	// Wired here at the CLI rather than inside the bun child because we
	// can't ask the child to restart itself gracefully without dropping
	// the parent's process-group + signal plumbing.
	// `serverRestartPending` covers the whole lifecycle (debounce + the async
	// restart), not just the debounce window — so a burst of edits can't kick
	// off OVERLAPPING restarts that each capture the same `old` proc and spawn
	// two replacements (one binds the port, the other slides to the next).
	// Edits that land mid-restart set `serverRestartQueued` so exactly one
	// follow-up restart runs after the current one settles.
	let serverRestartPending = false;
	let serverRestartQueued = false;
	const runServerRestart = async () => {
		serverRestartQueued = false;
		try {
			await restartServer();
		} catch (err) {
			console.error(cliTag('\x1b[31m', `Restart failed: ${err}`));
		}
		// An edit landed while we were restarting → run exactly one more.
		if (serverRestartQueued) {
			await runServerRestart();

			return;
		}
		serverRestartPending = false;
	};
	const scheduleServerRestart = (filePath: string) => {
		if (serverRestartPending) {
			serverRestartQueued = true;

			return;
		}
		serverRestartPending = true;
		const relPath = filePath.startsWith(process.cwd())
			? filePath.slice(process.cwd().length + 1)
			: filePath;
		console.log(
			cliTag(
				'\x1b[36m',
				`Server file changed: ${relPath} — restarting...`
			)
		);
		setTimeout(() => {
			void runServerRestart();
		}, 80);
	};
	try {
		const { watch } = await import('node:fs');
		const { dirname } = await import('node:path');
		const absServerEntry = resolvePath(serverEntry);
		const serverEntryDir = dirname(absServerEntry);
		// Watch the project root non-recursively. Two things this covers
		// that the bun child's internal watchers don't:
		//
		// 1. Project-root config files the framework / Bun / TS read once
		//    at startup: `.env`, `tsconfig.json`, `tailwind.config.ts`,
		//    `bun.lock`, `package.json`, custom shell scripts.
		// 2. Project-root config files this watcher is the *fallback*
		//    for. The server entry itself (`server.ts`) is now handled
		//    in-place by the dev runtime's `serverEntryWatcher` (Path
		//    B — see docs/ABSOLUTE_CONFIG_TOGGLE_LIMITATION.md): it dynamic-
		//    imports the entry with a cache-bust query and the
		//    `networking` plugin swaps the live Bun.serve handler via
		//    `app.server.reload({ fetch })`. We skip the entry's
		//    basename below so we don't race the in-place reload.
		//    If the in-place re-eval fails, the entry watcher falls
		//    back to emitting `[abs:restart]` which lands here via
		//    handleChunk and triggers the full restart.
		//
		// Atomic-write-aware: editors that write `.tmp` then rename
		// invalidate inode-based file watches after the first save,
		// while directory watches survive the rename and continue
		// to observe future changes. We watch the directory and
		// dispatch on the event's filename.
		// Skip build/output directory entries that the dev server
		// itself writes to, plus a few editor-ish suffixes.
		const ROOT_RESTART_DENY = new Set([
			'build',
			'dist',
			'node_modules',
			'.absolutejs',
			'.git',
			'.test-builds',
			'compiled',
			'generated',
			'indexes'
		]);
		// Atomic-write artifacts that exist for milliseconds before being
		// renamed over the real target — firing a restart on them either
		// races the real edit or wastes a cycle.
		const isAtomicWriteTemp = (filename: string) =>
			filename.endsWith('.log') ||
			isEditorTempFile(filename) ||
			isAbsoluteServerEntryCopyPath(filename);
		// The dev runtime's `serverEntryWatcher` handles the entry's
		// basename AND `absolute.config.ts` in-place — skip both
		// here so we don't double-fire the restart pipeline. If the
		// dev runtime can't apply a config change in place
		// (framework removal, port/buildDir change), it emits the
		// `[abs:restart]` marker which lands here via handleChunk.
		const serverEntryBasename = absServerEntry.slice(
			absServerEntry.lastIndexOf('/') + 1
		);
		const configBasename = configPath
			? configPath.slice(configPath.lastIndexOf('/') + 1)
			: 'absolute.config.ts';
		// Atomic-rename recovery (Linux/Node): `fs.watch` reliably
		// delivers IN_MOVED_FROM for the temp filename in an atomic
		// rename (sed -i, vim default, prettier, VSCode, etc.) but
		// drops IN_MOVED_TO for the destination when the destination
		// already existed in the watched dir. Without recovery,
		// editor saves to existing root-level files (`.env`,
		// `tsconfig.json`, etc.) are invisible to this watcher and
		// no restart fires. Same pattern as `fileWatcher.ts` /
		// `serverEntryWatcher.ts`.
		const ATOMIC_RECOVERY_WINDOW_MS = 1000;
		const ATOMIC_RECOVERY_DELAY_MS = 25;
		const recentlyHandled = new Map<string, number>();
		const handleCandidate = (filename: string) => {
			if (filename.includes('/') || filename.includes('\\')) return;
			if (filename === serverEntryBasename) return;
			if (filename === configBasename) return;
			if (ROOT_RESTART_DENY.has(filename)) return;
			// Code modules next to the entry belong to the server process: it
			// updates them in place, or prints the restart marker for one it
			// cannot. Documents and tests never need a restart.
			if (
				!changeNeedsRestart(join(serverEntryDir, filename), () => false)
			)
				return;
			const now = Date.now();
			const last = recentlyHandled.get(filename) ?? 0;
			if (now - last < 100) return;
			recentlyHandled.set(filename, now);
			scheduleServerRestart(join(serverEntryDir, filename));
		};
		const recoveryScan = async () => {
			let entries: import('node:fs').Dirent[];
			try {
				const { readdirSync } = await import('node:fs');
				entries = readdirSync(serverEntryDir, { withFileTypes: true });
			} catch {
				return;
			}
			const { statSync } = await import('node:fs');
			const now = Date.now();
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				if (isAtomicWriteTemp(entry.name)) continue;
				let fileStat: ReturnType<typeof statSync>;
				try {
					fileStat = statSync(join(serverEntryDir, entry.name));
				} catch {
					continue;
				}
				if (now - fileStat.ctimeMs > ATOMIC_RECOVERY_WINDOW_MS)
					continue;
				handleCandidate(entry.name);
			}
		};
		let atomicRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
		const scheduleAtomicRecovery = () => {
			if (atomicRecoveryTimer) clearTimeout(atomicRecoveryTimer);
			// fs.watch can report creation of the temporary inode before the
			// synchronous rename lands. Scan after the short event burst settles
			// so the destination's new ctime is observable even when Linux drops
			// the corresponding IN_MOVED_TO event.
			atomicRecoveryTimer = setTimeout(() => {
				atomicRecoveryTimer = undefined;
				void recoveryScan();
			}, ATOMIC_RECOVERY_DELAY_MS);
		};
		const watcher = watch(
			serverEntryDir,
			{ recursive: false },
			(event, filename) => {
				if (!filename || isAbsoluteServerEntryCopyPath(filename))
					return;
				if (isAtomicWriteTemp(filename)) {
					if (event === 'rename') scheduleAtomicRecovery();

					return;
				}
				handleCandidate(filename);
			}
		);
		// Stop watcher on parent exit so we don't leak the inotify fd.
		const closeWatcher = () => {
			if (atomicRecoveryTimer) clearTimeout(atomicRecoveryTimer);
			try {
				watcher.close();
			} catch {
				/* already closed */
			}
		};
		process.once('exit', closeWatcher);
		process.once('SIGINT', closeWatcher);
		process.once('SIGTERM', closeWatcher);

		// (The `[abs:restart]` marker emitted from the bun child's
		// stdout is consumed by `handleChunk` inline as stdout
		// streams in — see definition above. Covers files inside
		// framework / source directories that fall through every
		// HMR pipeline.)
	} catch (err) {
		console.error(
			cliTag('\x1b[33m', `Failed to set up server entry watcher: ${err}`)
		);
	}

	let frameworks: string[] = [];
	try {
		const cfg = await loadConfig(configPath);
		frameworks = [
			cfg.reactDirectory && 'react',
			cfg.htmlDirectory && 'html',
			cfg.htmxDirectory && 'htmx',
			cfg.svelteDirectory && 'svelte',
			cfg.vueDirectory && 'vue',
			cfg.angularDirectory && 'angular'
		].filter((val): val is string => Boolean(val));
	} catch {
		/* config may not be loadable — frameworks stays empty */
	}
	updateInstance(instancePid, { frameworks });

	// Server source edits are applied in place by the child's backend HMR
	// (docs/BACKEND_HMR.md); frontend files by the HMR watcher in the same
	// process.

	sendTelemetryEvent('dev:start', { entry: serverEntry, frameworks });

	// Signal a child and its whole process group. With `detached: true` the
	// child leads its own group, so the negative-PID target cascades to
	// the bun child and every descendant; the single-PID path is the fallback
	// when the group send fails (e.g. the leader already reaped).
	const signalChildTree = (proc: ChildProcess, signal: NodeJS.Signals) => {
		const childPid = proc.pid;
		if (typeof childPid !== 'number') return;
		try {
			process.kill(-childPid, signal);

			return;
		} catch {
			/* fall through to single-process kill */
		}
		try {
			process.kill(childPid, signal);
		} catch {
			/* already exited */
		}
	};

	const killChildTree = (signal: NodeJS.Signals) =>
		signalChildTree(serverProcess, signal);

	// Fully terminate a child and WAIT for it to exit — so its listening
	// socket is released before anything tries to rebind the port. SIGTERM
	// first; if the child is mid-reload and ignores it, force SIGKILL after
	// a grace window so a restart can never wedge waiting on a stuck child.
	const FORCE_KILL_GRACE_MS = 2 * MILLISECONDS_IN_A_SECOND;
	const terminateChild = (proc: ChildProcess) =>
		new Promise<void>((_resolve) => {
			if (proc.exitCode !== null || typeof proc.pid !== 'number') {
				_resolve();

				return;
			}
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				_resolve();
			};
			proc.once('exit', finish);
			signalChildTree(proc, 'SIGTERM');
			const killTimer = setTimeout(() => {
				signalChildTree(proc, 'SIGKILL');
			}, FORCE_KILL_GRACE_MS);
			unrefTimer(killTimer);
		});

	const cleanup = async (exitCode = 0) => {
		if (cleaning) return;
		cleaning = true;
		sendTelemetryEvent('dev:session-duration', {
			duration: Math.round(
				(Date.now() - sessionStart) / MILLISECONDS_IN_A_SECOND
			),
			entry: serverEntry
		});
		if (interactive) interactive.dispose();
		releaseParentListener();
		tunnelClient?.close();
		androidDevAbort.abort();
		androidNativeWatcher?.close();
		iosDevAbort.abort();
		iosNativeWatcher?.close();
		expoDevAbort.abort();
		expoNativeWatcher?.close();
		if (expoDevStart) await expoDevStart.catch(() => undefined);
		if (androidDevSession) {
			await androidDevSession.close();
		} else if (androidDevProject) {
			await requireMobileDev()
				.repairAbsoluteAndroidDevSession(androidDevProject.projectRoot)
				.catch(() => undefined);
		}
		if (iosDevSession) {
			await iosDevSession.close();
		} else if (iosDevProject) {
			if (!iosDevProject.remote)
				await requireMobileDev()
					.repairAbsoluteIosDevSession(iosDevProject.projectRoot)
					.catch(() => undefined);
		}
		if (expoDevSession) await expoDevSession.close();
		if (paused) sendSignal('SIGCONT');
		killChildTree('SIGTERM');
		await new Promise<void>((_resolve) => {
			if (serverProcess.exitCode !== null) {
				_resolve();

				return;
			}
			serverProcess.once('exit', () => _resolve());
			// Last-resort SIGKILL if the child didn't exit in 2s.
			const forceKillTimer = setTimeout(() => {
				killChildTree('SIGKILL');
			}, 2000);
			unrefTimer(forceKillTimer);
		});
		if (scripts) await stopDatabase(scripts);
		try {
			instanceLog.end();
		} catch {
			/* already closed */
		}
		deregisterInstance(instancePid);
		removeHeapPreload();
		process.exit(exitCode);
	};

	// Set while `restartServer` deliberately kills the child, so the exit
	// monitor doesn't mistake the intentional kill for a crash and respawn a
	// competing child.
	let intentionalRestart = false;
	const restartServer = async () => {
		serverReady = false;
		console.log(cliTag('\x1b[36m', 'Restarting server...'));
		sendTelemetryEvent('dev:restart', { entry: serverEntry });
		const old = serverProcess;
		if (paused) {
			sendSignal('SIGCONT');
			paused = false;
		}
		// Kill the old child (whole group) and WAIT for it to exit BEFORE
		// spawning the replacement. Spawning first lets the new child lose
		// the port race — it slides to the next port in the range while the
		// old child lingers serving STALE code on the original port, so the
		// browser keeps hitting the pre-edit bundle and the restart looks
		// like a no-op. Terminating first guarantees the port is free so the
		// replacement rebinds the SAME port.
		//
		// `intentionalRestart` tells `monitorServer` this exit is deliberate
		// so it doesn't fire the crash-respawn path (which would race this
		// spawn and double-bind / wedge the port). The monitor parks until
		// the replacement is installed, then resumes watching it.
		intentionalRestart = true;
		await terminateChild(old);
		serverProcess = await spawnServer();
		intentionalRestart = false;
		console.log(cliTag('\x1b[32m', 'Server restarted.'));
	};

	const sendSignalToGroup = (signal: 'SIGSTOP' | 'SIGCONT') => {
		const childPid = serverProcess.pid;
		if (typeof childPid !== 'number') return false;
		try {
			process.kill(-childPid, signal);

			return true;
		} catch {
			return false;
		}
	};

	const sendSignal = (signal: 'SIGSTOP' | 'SIGCONT') => {
		if (sendSignalToGroup(signal)) return;
		const childPid = serverProcess.pid;
		if (typeof childPid !== 'number') return;
		try {
			process.kill(childPid, signal);
		} catch {
			/* already exited */
		}
	};

	const togglePause = () => {
		if (paused) {
			sendSignal('SIGCONT');
			paused = false;
			console.log(cliTag('\x1b[32m', 'Server resumed.'));
		} else {
			sendSignal('SIGSTOP');
			paused = true;
			console.log(
				`${cliTag('\x1b[33m', 'Server paused.')} \x1b[90m[paused]\x1b[0m`
			);
		}
	};

	const runShellCommand = async (command: string) => {
		await $`${{ raw: command }}`
			.env({ ...process.env, FORCE_COLOR: '1' })
			.nothrow();
	};

	const openInBrowser = async () => {
		const url = `http://${resolvedDev.host === '0.0.0.0' ? 'localhost' : resolvedDev.host}:${port}`;
		const { platform } = process;
		const isWSL = platform === 'linux' && isWSLEnvironment();
		let cmd: string;
		if (isWSL) {
			cmd = 'cmd.exe';
		} else if (platform === 'darwin') {
			cmd = 'open';
		} else if (platform === 'win32') {
			cmd = 'start';
		} else {
			cmd = 'xdg-open';
		}
		const args = isWSL ? ['/c', 'start', url] : [url];
		try {
			Bun.spawn([cmd, ...args], {
				stderr: 'ignore',
				stdout: 'ignore'
			});
			console.log(cliTag('\x1b[36m', `Opening ${url}`));
		} catch {
			console.log(
				cliTag('\x1b[33m', `Could not open browser. Visit ${url}`)
			);
		}
	};

	const triggerHeapSnapshot = () => {
		if (!heapSnapshotEnabled) {
			console.log(
				cliTag('\x1b[33m', 'Heap snapshot unavailable (no preload).')
			);

			return;
		}
		const childPid = serverProcess.pid;
		if (childPid === undefined) return;

		try {
			process.kill(childPid, 'SIGUSR2');
			console.log(cliTag('\x1b[36m', 'Capturing heap snapshot...'));
		} catch {
			console.log(
				cliTag(
					'\x1b[33m',
					'Could not signal the server for a snapshot.'
				)
			);
		}
	};

	interactive = createInteractiveHandler({
		shell: runShellCommand,
		clear: () => {
			process.stdout.write('\x1Bc');
		},
		heapSnapshot: () => {
			triggerHeapSnapshot();
		},
		...(androidDevProject || iosDevProject || expoDevProject
			? {
					device: () => {
						if (androidDevProject) {
							const target = androidDevSession
								? `${androidDevSession.serial}, ${androidDevSession.state}`
								: androidDevState;
							console.log(
								cliTag(
									'\x1b[36m',
									`Android target: ${target}; HMR port ${port}.`
								)
							);
						}
						if (iosDevProject) {
							const target = iosDevSession
								? `${iosDevSession.udid}, ${iosDevSession.state}`
								: iosDevState;
							console.log(
								cliTag(
									'\x1b[35m',
									`iOS target: ${target}; HMR port ${port}.`
								)
							);
						}
						if (expoDevProject) {
							console.log(
								cliTag(
									'\x1b[35m',
									`Expo targets: ${[
										...expoDevProject.platforms,
										...(expoDevProject.remoteIos
											? ['ios (Remote Mac)']
											: [])
									].join(
										', '
									)}; state ${expoDevState}; Metro ${expoMetroPort ?? 'not allocated'}; AbsoluteJS HMR ${port}.`
								)
							);
						}
					},
					relaunchDevice: async () => {
						if (androidDevProject && !androidDevSession) {
							console.log(
								cliTag(
									'\x1b[33m',
									`Android target is not ready (${androidDevState}).`
								)
							);
						} else if (androidDevSession) {
							await androidDevSession.relaunch();
						}
						if (iosDevProject && !iosDevSession) {
							console.log(
								cliTag(
									'\x1b[33m',
									`iOS target is not ready (${iosDevState}).`
								)
							);
						} else if (iosDevSession) {
							await iosDevSession.relaunch();
						}
						if (expoDevProject) {
							console.log(
								cliTag(
									'\x1b[33m',
									'Expo relaunch uses the development-client menu for now; native builds relaunch automatically.'
								)
							);
						}
					}
				}
			: {}),
		help: () => {
			printHelp(
				'server',
				androidDevProject !== null ||
					iosDevProject !== null ||
					expoDevProject !== undefined
			);
		},
		open: () => openInBrowser(),
		pause: () => {
			togglePause();
		},
		quit: () => {
			cleanup(0);
		},
		restart: () => restartServer()
	});

	/* The build directory lock, acquired at the top of this function,
	 * registered signal handlers that exit — ahead of these, so `cleanup`
	 * never ran on a signal: the CLI was gone in 2ms with the dev server
	 * still alive and its lock already released, the 2s SIGKILL fallback
	 * for a server that will not stop never armed, and the database,
	 * mobile sessions and registry entry were left as they were. */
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
	process.on('exit', () => {
		// Best-effort sync cascade so SIGKILL on the parent process group
		// doesn't strand the child. (process.on('exit') is sync-only.)
		const childPid = serverProcess.pid;
		if (typeof childPid !== 'number') return;
		try {
			process.kill(-childPid, 'SIGTERM');
		} catch {
			/* already exited */
		}
	});

	/** §1.3 (continued) — Detect parent-process death.
	 *
	 *  SIGKILL on the outer `bun dev` package-script wrapper can't run a
	 *  handler. The wrapper dies instantly, this `absolute dev` process
	 *  gets reparented to init (PID 1), and the bun grandchild
	 *  it spawned keeps running — bound to the dev port, untouched by
	 *  any cleanup code. Polling `process.ppid` is the only portable
	 *  way to notice (nodemon, PM2 do the same). When the parent
	 *  changes — either it died (we get reparented to init = ppid 1)
	 *  or some other process inherited us — kill the child tree and
	 *  exit ourselves so the orphan doesn't survive. */
	const initialPpid = process.ppid;
	const ppidWatcher = setInterval(() => {
		if (process.ppid !== initialPpid) {
			clearInterval(ppidWatcher);
			cleanup(0);
		}
	}, 1000);
	// Don't keep the event loop alive just for the watcher.
	unrefTimer(ppidWatcher);

	printHint();

	// Crash-loop rate limit. A persistently-crashing child (e.g. a syntax
	// error in `server.ts` that doesn't get fixed) would otherwise respawn
	// forever, spamming the terminal. Count consecutive short-lived children,
	// resetting only after one survives long enough to be considered healthy.
	// This remains deterministic when compilation makes each failed boot take
	// several seconds; a rolling wall-clock window could otherwise restart a
	// broken server forever on a busy machine.
	const HEALTHY_CHILD_UPTIME_MS = 10_000;
	const MAX_CONSECUTIVE_CRASHES = 5;
	let consecutiveCrashes = 0;
	let serverSpawnedAt = Date.now();

	const handleServerExit = async (exitCode: number | null) => {
		if (exitCode === SIGINT_EXIT_CODE || exitCode === SIGTERM_EXIT_CODE) {
			await cleanup(0);

			return false;
		}
		const childUptimeMs = Date.now() - serverSpawnedAt;
		if (childUptimeMs >= HEALTHY_CHILD_UPTIME_MS) {
			consecutiveCrashes = 0;
		}
		consecutiveCrashes++;
		if (consecutiveCrashes > MAX_CONSECUTIVE_CRASHES) {
			console.error(
				cliTag(
					'\x1b[31m',
					`Server has crashed ${consecutiveCrashes} consecutive times without remaining healthy for ${Math.round(
						HEALTHY_CHILD_UPTIME_MS / 1000
					)}s — refusing to restart. Fix the error above and run \`absolute dev\` again.`
				)
			);
			sendTelemetryEvent('dev:server-crash-loop', {
				crashes: consecutiveCrashes,
				entry: serverEntry,
				windowMs: HEALTHY_CHILD_UPTIME_MS
			});
			await cleanup(1);

			return false;
		}
		console.error(
			cliTag(
				'\x1b[31m',
				`Server exited (code ${exitCode}), restarting...`
			)
		);
		sendTelemetryEvent('dev:server-crash', {
			entry: serverEntry,
			exitCode: exitCode ?? -1
		});
		serverProcess = await spawnServer();
		serverSpawnedAt = Date.now();

		return true;
	};

	// Poll until an in-flight intentional restart has installed the
	// replacement child (recursive, not a loop, to keep each await a tail
	// step). Bounded in practice by spawn latency (sub-second).
	const waitForIntentionalRestart = async () => {
		if (!intentionalRestart) return;
		await Bun.sleep(RESTART_PARK_POLL_MS);
		await waitForIntentionalRestart();
	};

	const monitorServer = async () => {
		if (cleaning) {
			return;
		}
		const current = serverProcess;
		const exitCode = await new Promise<number | null>((_resolve) => {
			if (current.exitCode !== null) {
				_resolve(current.exitCode);

				return;
			}
			current.once('exit', (code) => _resolve(code));
		});
		// Skip the crash path when this exit was a deliberate restart kill —
		// park until `restartServer` installs the replacement, then resume
		// monitoring whatever `serverProcess` now points at.
		if (intentionalRestart) {
			await waitForIntentionalRestart();
			await monitorServer();

			return;
		}
		if (cleaning || serverProcess !== current) {
			await monitorServer();

			return;
		}
		const shouldContinue = await handleServerExit(exitCode);
		if (!shouldContinue) {
			return;
		}

		await monitorServer();
	};

	await monitorServer();
};
