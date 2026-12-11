import { withClientBasePath } from './basePath';
/* AbsoluteJS HMR Client - Entry point
   Initializes WebSocket connection, dispatches messages to framework handlers */

import { hmrState } from './hmrState';
import { HMR_UPDATE_TIMEOUT_MS, PING_INTERVAL_MS } from './constants';
import {
	RECONNECT_GIVE_UP_MS,
	missedWhileDisconnected,
	reconnectDelayMs,
	type ServerSnapshot
} from './reconnect';
import { detectCurrentFramework } from './frameworkDetect';
import { captureServerDOM } from './domTracker';
import {
	absoluteHmrClientTarget,
	restoreAbsoluteHmrApply,
	sendAbsoluteHmrTiming,
	setCurrentHmrSource
} from './hmrTiming';
import { hideErrorOverlay, showErrorOverlay } from './errorOverlay';
import { installAbsoluteNativeSyncDevtools } from './syncDevtools';
import { installDevToolbar } from './devToolbar';
import { dispatchAngularComponentUpdate } from './handlers/angularHmrShim';
import { handleIslandUpdate } from './handlers/islands';
import { reloadServerOnlyPage, reloadsServerOnlyPage } from './serverOnlyPage';
import { handleReactServerReload, handleReactUpdate } from './handlers/react';
import { CODE_UPDATES, watchStartup } from './startupFailure';
import { handleHTMLUpdate, handleScriptUpdate } from './handlers/html';
import { handleHTMXUpdate } from './handlers/htmx';
import { handleSvelteUpdate } from './handlers/svelte';
import { handleVueUpdate } from './handlers/vue';
import { reloadCSSStylesheets, refreshStaticAsset } from './cssUtils';
import {
	handleFullReload,
	handleManifest,
	handleModuleUpdate,
	handleRebuildComplete,
	handleRebuildError
} from './handlers/rebuild';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isStringRecord = (value: unknown): value is Record<string, string> =>
	isRecord(value) &&
	Object.values(value).every((entry) => typeof entry === 'string');

restoreAbsoluteHmrApply();
const nativeDeviceAdapterPath = '/__absolute/native-device-adapter.js';
const mobilePreviewClientPath = '/__absolute/mobile-preview-client.js';
const hmrClientTarget = absoluteHmrClientTarget();

const isMobilePreviewClient = (
	value: unknown
): value is { installAbsoluteMobilePreview: () => void } =>
	isRecord(value) && typeof value.installAbsoluteMobilePreview === 'function';

/* Both mobile runtimes live outside the page graph. The dev server serves
 * them only for projects with `config.mobile`, and the specifiers are
 * runtime strings, so a web-only project never bundles, loads, or executes
 * `@absolutejs/devices`, the preview fetch simulation, or a native adapter.
 * The preview install rides the same readiness promise as the native
 * adapters, so `__ABS_NATIVE_DEVICES_READY__` means the same thing on every
 * non-web target: the device adapter is installed. */
const installMobilePreview = () =>
	import(mobilePreviewClientPath).then((module: unknown) => {
		if (!isMobilePreviewClient(module)) {
			throw new TypeError(
				'The mobile preview client did not export installAbsoluteMobilePreview.'
			);
		}
		module.installAbsoluteMobilePreview();

		return undefined;
	});
const loadNativeDeviceAdapter = () => {
	if (hmrClientTarget === 'web') return Promise.resolve();
	if (hmrClientTarget === 'mobile-preview') return installMobilePreview();

	return import(nativeDeviceAdapterPath).then(() => undefined);
};
const nativeDeviceAdapterReady = loadNativeDeviceAdapter();
Reflect.set(
	globalThis,
	'__ABS_NATIVE_DEVICES_READY__',
	nativeDeviceAdapterReady
);
Reflect.set(globalThis, '__ABS_NATIVE_DEVICES_READY_STATE__', 'loading');
void nativeDeviceAdapterReady.then(
	() => {
		Reflect.set(globalThis, '__ABS_NATIVE_DEVICES_READY_STATE__', 'ready');
	},
	(error) => {
		Reflect.set(globalThis, '__ABS_NATIVE_DEVICES_READY_STATE__', 'failed');
		console.error(
			'[Absolute Mobile] Native device adapter failed to load:',
			error
		);
	}
);
const removeNativeSyncDevtools =
	hmrClientTarget === 'web'
		? () => undefined
		: installAbsoluteNativeSyncDevtools();

/* Lightweight "server disconnected" banner, shown while the socket is
 * down (a dropped network or a restarting server) and the client reconnects.
 * The page reloads on recovery only if it missed an update. Kept separate from the compile
 * error overlay so it never clobbers a build-error message. The
 * `data-hmr-overlay` attribute exempts it from HMR DOM diffing. */
const CONNECTION_LOST_BANNER_ID = 'absolutejs-connection-lost';
const showConnectionLostBanner = () => {
	if (typeof document === 'undefined' || !document.body) return;
	if (document.getElementById(CONNECTION_LOST_BANNER_ID)) return;
	const banner = document.createElement('div');
	banner.id = CONNECTION_LOST_BANNER_ID;
	banner.setAttribute('data-hmr-overlay', 'true');
	banner.style.cssText = [
		'position:fixed',
		'left:0',
		'right:0',
		'bottom:0',
		'z-index:2147483646',
		'padding:10px 16px',
		'font:600 13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace',
		'color:#fff',
		'background:#b91c1c',
		'text-align:center',
		'box-shadow:0 -2px 12px rgba(0,0,0,0.3)'
	].join(';');
	banner.textContent =
		navigator.onLine === false
			? 'AbsoluteJS · offline — reconnects when the network is back'
			: 'AbsoluteJS · dev server disconnected — reconnecting…';
	document.body.appendChild(banner);
};
const hideConnectionLostBanner = () => {
	if (typeof document === 'undefined') return;
	const banner = document.getElementById(CONNECTION_LOST_BANNER_ID);
	if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
};

// Initialize HMR globals
if (typeof window !== 'undefined') {
	window.__ABS_HMR_TARGET__ = absoluteHmrClientTarget();
	if (!window.__HMR_MANIFEST__) {
		window.__HMR_MANIFEST__ = {};
	}
	if (!window.__HMR_MODULE_UPDATES__) {
		window.__HMR_MODULE_UPDATES__ = [];
	}
	if (!window.__HMR_MODULE_VERSIONS__) {
		window.__HMR_MODULE_VERSIONS__ = {};
	}
	if (!window.__HMR_SERVER_VERSIONS__) {
		window.__HMR_SERVER_VERSIONS__ = {};
	}
	// Static pages: remember the server-rendered text of elements with an
	// id, so an HMR update can tell script changes from edited markup.
	const framework = window.__HMR_FRAMEWORK__;
	if (
		(framework === 'html' || framework === 'htmx') &&
		typeof document !== 'undefined'
	) {
		captureServerDOM(document.body);
	}
}

// Catch uncaught runtime errors and show the error overlay
window.addEventListener('error', (evt) => {
	if (!evt.error) return;
	const isErr = evt.error instanceof Error;
	showErrorOverlay({
		framework: detectCurrentFramework() || undefined,
		kind: 'runtime',
		message: isErr ? evt.error.message : String(evt.error),
		stack: isErr ? evt.error.stack : undefined
	});
});

/* A problem the page's own code found and wants on the overlay, such as
 * a Vue hydration mismatch (build/compileVue.ts): it is not thrown, so
 * the listeners above never see it. */
window.addEventListener('absolute:dev-error', (evt) => {
	if (!(evt instanceof CustomEvent)) return;
	const { detail }: { detail: unknown } = evt;
	if (!detail || typeof detail !== 'object') return;
	const message = Reflect.get(detail, 'message');
	const stack = Reflect.get(detail, 'stack');
	const framework = Reflect.get(detail, 'framework');
	showErrorOverlay({
		framework:
			typeof framework === 'string'
				? framework
				: detectCurrentFramework() || undefined,
		kind: 'runtime',
		message: typeof message === 'string' ? message : 'Runtime error',
		stack: typeof stack === 'string' ? stack : undefined
	});
});

window.addEventListener('unhandledrejection', (evt) => {
	if (!evt.reason) return;
	const isErr = evt.reason instanceof Error;
	showErrorOverlay({
		framework: detectCurrentFramework() || undefined,
		kind: 'runtime',
		message: isErr ? evt.reason.message : String(evt.reason),
		stack: isErr ? evt.reason.stack : undefined
	});
});

const hmrUpdateTypes = new Set([
	'angular:component-update',
	'angular:rebootstrap',
	'angular-update',
	'react-update',
	'html-update',
	'htmx-update',
	'vue-update',
	'svelte-update',
	'island-update',
	'style-update',
	'module-update',
	'rebuild-start'
]);

type HMRMessage = {
	data: {
		assetUrl?: string;
		toolbarPosition?: unknown;
		affectedFrameworks?: string[];
		column?: number;
		error?: string;
		// BUN-REACT-REFRESH-LEGACY: false only on stock Bun (see handlers/react.ts).
		fastRefreshSupported?: boolean;
		file?: string;
		lastBroadcastAt?: number;
		framework?: string;
		hasCSSChanges?: boolean;
		hasComponentChanges?: boolean;
		html?: string;
		islands?: unknown;
		line?: number;
		lineText?: string;
		manifest?: Record<string, string>;
		moduleUrls?: string[];
		moduleVersions?: Record<string, number>;
		pageModuleUrl?: string;
		pageModuleUrls?: Record<string, string>;
		primarySource?: string;
		scriptUrl?: string;
		serverDuration?: number;
		serverStartedAt?: number;
		serverVersions?: Record<string, number>;
	};
	timestamp?: number;
	type: string;
};

const handleStylesheetUpdate = (message: HMRMessage) => {
	if (message.data.assetUrl) refreshStaticAsset(message.data.assetUrl);
	const clientStart = performance.now();
	void reloadCSSStylesheets(message.data.manifest ?? {}).then((applied) =>
		sendAbsoluteHmrTiming({
			clientStart,
			kind: 'css',
			outcome: applied ? 'applied' : 'failed',
			serverMs: message.data.serverDuration,
			...(message.data.primarySource === undefined
				? {}
				: { source: message.data.primarySource }),
			updateId: message.timestamp
		})
	);
};

const startupFailed = watchStartup(window);

const handleHMRMessage = (message: HMRMessage) => {
	/* The page never started: a fresh load is the only way the new code
	 * reaches it (startupFailure.ts). */
	if (startupFailed() && CODE_UPDATES.has(message.type)) {
		window.location.reload();

		return;
	}
	if (hmrUpdateTypes.has(message.type)) {
		hmrState.isHMRUpdating = true;
		setTimeout(() => {
			hmrState.isHMRUpdating = false;
		}, HMR_UPDATE_TIMEOUT_MS);
	}

	if (reloadsServerOnlyPage(message)) {
		void reloadServerOnlyPage();

		return;
	}

	switch (message.type) {
		case 'manifest':
			if (hmrClientTarget === 'web')
				installDevToolbar(message.data?.toolbarPosition);
			handleManifest(message);
			break;
		case 'rebuild-start':
			break;
		case 'rebuild-complete':
			handleRebuildComplete(message);
			break;
		case 'framework-update':
			break;
		case 'module-update':
			hideErrorOverlay();
			handleModuleUpdate(message);
			break;
		case 'server-entry-reloaded':
			handleReactServerReload();
			break;
		case 'react-update':
			handleReactUpdate(message);
			break;
		case 'island-update':
			handleIslandUpdate(message);
			break;
		case 'script-update':
			hideErrorOverlay();
			handleScriptUpdate(message);
			break;
		case 'html-update':
			hideErrorOverlay();
			handleHTMLUpdate(message);
			break;
		case 'htmx-update':
			hideErrorOverlay();
			handleHTMXUpdate(message);
			break;
		case 'svelte-update':
			hideErrorOverlay();
			handleSvelteUpdate(message);
			break;
		case 'vue-update':
			hideErrorOverlay();
			handleVueUpdate(message);
			break;
		case 'angular:component-update': {
			// Surgical-HMR fast path. Server resolved the changed
			// file → owning component classes and emitted one
			// message per affected component. Our injected
			// `__ng_hmr_load` blocks (see hmrInjectionPlugin.ts)
			// listen here and re-fetch the applyMetadata module.
			hideErrorOverlay();
			const { data } = message;
			if (isRecord(data)) {
				const id = Reflect.get(data, 'id');
				if (typeof id !== 'string') break;
				dispatchAngularComponentUpdate({
					id,
					timestamp:
						typeof message.timestamp === 'number'
							? message.timestamp
							: Date.now()
				});
			}
			break;
		}
		case 'angular:rebootstrap': {
			// Tier 1 fallback. The user's edit changed structure
			// the surgical path can't safely apply
			// (constructor/decorator/imports change, service edit,
			// etc.). The bundle has already been rebuilt server-side
			// and the manifest is updated. Call the chunk's baked-in
			// hook (set by the hydration template in compileAngular.ts)
			// to dynamic-import the fresh bundle URL — re-importing
			// re-runs the destroy + bootstrapApplication block.
			hideErrorOverlay();
			const { data } = message;
			if (isRecord(data) && isStringRecord(data.manifest)) {
				const { manifest } = data;
				window.__HMR_MANIFEST__ = manifest;
			}
			const rebootstrap = Reflect.get(
				window,
				'__ABS_ANGULAR_REBOOTSTRAP__'
			);
			if (typeof rebootstrap === 'function') {
				Promise.resolve(rebootstrap()).catch((err) => {
					console.error(
						'[absolutejs] angular:rebootstrap failed',
						err
					);
				});
			} else {
				// No hook = no Angular page loaded, or the hook
				// hasn't run yet. Falling back to a full reload is
				// safe and correct.
				window.location.reload();
			}
			break;
		}
		case 'rebuild-error':
			handleRebuildError(message);
			break;
		case 'full-reload':
			handleFullReload(message);
			break;
		case 'pong':
			break;
		case 'style-update':
			handleStylesheetUpdate(message);
			break;
		case 'angular-update':
			if (detectCurrentFramework() === 'angular') {
				handleStylesheetUpdate(message);
			}
			break;
		default:
			break;
	}
};

// What the server said when this page last connected, and the newest update
// the page received: on reconnecting, the page reloads only if it missed one.
let serverSnapshot: ServerSnapshot | undefined;
let lastReceivedAt = 0;
let reconnectAttempt = 0;
let disconnectedAt = 0;

const scheduleReconnect = (connect: () => void) => {
	if (hmrState.reconnectTimeout) clearTimeout(hmrState.reconnectTimeout);
	if (!disconnectedAt) disconnectedAt = Date.now();
	if (Date.now() - disconnectedAt > RECONNECT_GIVE_UP_MS) return;
	// An offline browser waits for the network instead of spending attempts.
	if (navigator.onLine === false) return;
	hmrState.reconnectTimeout = setTimeout(
		connect,
		reconnectDelayMs(reconnectAttempt)
	);
	reconnectAttempt += 1;
};

const receivedSnapshot = (message: HMRMessage) => {
	const after: ServerSnapshot = {
		lastBroadcastAt: message.data.lastBroadcastAt,
		serverStartedAt: message.data.serverStartedAt
	};
	const missed = missedWhileDisconnected(
		serverSnapshot,
		after,
		lastReceivedAt
	);
	if (!serverSnapshot) lastReceivedAt = after.lastBroadcastAt ?? 0;
	serverSnapshot = after;

	return missed;
};

const connectHmrSocket = () => {
	// Determine WebSocket URL
	const wsHost = location.hostname;
	const wsPort =
		location.port || (location.protocol === 'https:' ? '443' : '80');
	const wsProtocol = location.protocol === 'https:' ? 'wss' : 'ws';
	// Under a base path the socket is reached through it too.
	const wsUrl = `${wsProtocol}://${wsHost}:${wsPort}${withClientBasePath('/hmr')}`;

	const wsc = new WebSocket(wsUrl);
	window.__HMR_WS__ = wsc;

	wsc.onopen = function () {
		hmrState.isConnected = true;
		reconnectAttempt = 0;
		disconnectedAt = 0;
		hideConnectionLostBanner();
		sessionStorage.setItem('__HMR_CONNECTED__', 'true');

		const currentFramework = detectCurrentFramework();
		wsc.send(
			JSON.stringify({
				framework: currentFramework,
				target: absoluteHmrClientTarget(),
				type: 'ready'
			})
		);

		if (hmrState.reconnectTimeout) {
			clearTimeout(hmrState.reconnectTimeout);
			hmrState.reconnectTimeout = null;
		}

		hmrState.pingInterval = setInterval(() => {
			if (wsc.readyState === WebSocket.OPEN && hmrState.isConnected) {
				wsc.send(JSON.stringify({ type: 'ping' }));
			}
		}, PING_INTERVAL_MS);
	};

	wsc.onmessage = function (event: MessageEvent) {
		let message;
		try {
			message = JSON.parse(event.data);
		} catch {
			return;
		}

		/* Before anything is applied: every timing this update produces
		 * belongs to this file.
		 *
		 * BOTH names, because the server uses both: a React update carries
		 * `primarySource` and an HTML one carries `sourceFile`. The server's
		 * own reader does the same (dev/webSocket.ts), and reading only the
		 * first left the file column empty for every HTML and CSS update. */
		const source: unknown =
			message?.data?.primarySource ?? message?.data?.sourceFile;
		setCurrentHmrSource(typeof source === 'string' ? source : undefined);

		if (message?.type === 'manifest' && receivedSnapshot(message)) {
			// The server restarted or sent updates while this page was
			// away; only a reload is sure to show the current build.
			window.location.reload();

			return;
		}
		if (
			typeof message?.timestamp === 'number' &&
			message.type !== 'manifest' &&
			message.type !== 'connected' &&
			message.type !== 'pong'
		)
			lastReceivedAt = Math.max(lastReceivedAt, message.timestamp);
		handleHMRMessage(message);
	};

	wsc.onclose = function () {
		if (window.__HMR_WS__ !== wsc) return;
		hmrState.isConnected = false;

		if (hmrState.pingInterval) {
			clearInterval(hmrState.pingInterval);
			hmrState.pingInterval = null;
		}

		// A proxy or a dev server can close cleanly while this document stays open.
		showConnectionLostBanner();
		scheduleReconnect(connectHmrSocket);
	};

	wsc.onerror = function () {
		hmrState.isConnected = false;
	};
};

// The network or the tab coming back is the moment to retry, not the next
// backoff step.
const reconnectNow = () => {
	if (
		hmrState.isConnected ||
		!disconnectedAt ||
		window.__HMR_WS__?.readyState === WebSocket.CONNECTING
	)
		return;
	reconnectAttempt = 0;
	if (hmrState.reconnectTimeout) clearTimeout(hmrState.reconnectTimeout);
	hmrState.reconnectTimeout = null;
	connectHmrSocket();
};

// Prevent multiple WebSocket connections
if (!(window.__HMR_WS__ && window.__HMR_WS__.readyState === WebSocket.OPEN)) {
	connectHmrSocket();
	window.addEventListener('online', reconnectNow);
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') reconnectNow();
	});

	window.addEventListener('beforeunload', () => {
		removeNativeSyncDevtools();
		if (hmrState.isHMRUpdating) {
			if (hmrState.pingInterval) clearInterval(hmrState.pingInterval);
			if (hmrState.reconnectTimeout)
				clearTimeout(hmrState.reconnectTimeout);

			return;
		}

		if (hmrState.pingInterval) clearInterval(hmrState.pingInterval);
		if (hmrState.reconnectTimeout) clearTimeout(hmrState.reconnectTimeout);
	});
}
