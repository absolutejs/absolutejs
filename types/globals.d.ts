declare global {
	/* Backend HMR (docs/BACKEND_HMR.md): shared by the dev bootstrap, the
	 * hot runtime, rewritten app modules and the networking plugin. */
	var __absoluteBackendHmr: boolean | undefined;
	var __absoluteHot: import('../src/dev/hot/runtime').AbsoluteHot | undefined;
	var __absoluteHotResources:
		import('../src/dev/hotResources').HotResourceState | undefined;
	var __absoluteLiveApp: object | undefined;
	var __absoluteHotRecords:
		Map<string, import('../src/dev/hot/runtime').ModuleRecord> | undefined;
	var __absoluteHotPlugin:
		import('../src/dev/hot/plugin').HotPluginState | undefined;
	var __absoluteHotApplyChain: Promise<unknown> | undefined;
	/** Server modules whose last update failed; retried after the next
	 *  update that applies (src/dev/hot/reload.ts). */
	var __absoluteHotFailedUpdates: Set<string> | undefined;
	var __absoluteHotSetupCleanups:
		| WeakMap<object, import('../src/dev/hot/appLifecycle').Hook[]>
		| undefined;
	var __absoluteReloadEntry:
		((cause: string) => Promise<boolean>) | undefined;
	/** Bumped by the dev rebuild after an island component changes; the
	 *  island server renderers drop their compiled/resolved copies when it
	 *  moves (src/core/islandServerGeneration.ts). */
	var __absoluteIslandServerGeneration: number | undefined;
	/* Server-side globals (Bun --hot reload state) */
	var __hmrServerStartup: boolean | undefined;
	var __hmrBuildDuration: number | undefined;
	var __absoluteVersion: string | undefined;
	var __hmrServerMtime: number | undefined;
	var __hmrSkipServerRestart: boolean | undefined;
	/** Whether the dev-only server-entry watcher has installed its filesystem
	 * watchers and can observe entry/configuration edits. */
	var __absoluteEntryWatcherReady: boolean | undefined;
	var __absoluteEntryCopies: Set<string> | undefined;
	/** Import-cost diagnostic (`ABSOLUTE_DEV_IMPORT_COST=1`). The recorder is
	 *  filled by the preloaded `onLoad` plugin, read by the report, and
	 *  written to by the dev bootstrap — three separate bundles, so it lives
	 *  here rather than in module state. Stays unset unless the flag is on. */
	var __absoluteImportCost:
		import('../src/dev/importCost/recorder').ImportCostRecorder | undefined;
	var __absoluteImportCostEnter: ((moduleIndex: number) => void) | undefined;
	var __absoluteImportCostExit: ((moduleIndex: number) => void) | undefined;
	var __absoluteImportCostReport: (() => Promise<void>) | undefined;
	var __absoluteEntryBootstrapSequence: number | undefined;
	var __absoluteEntryCleanupRegistered: boolean | undefined;
	var __absoluteHotRejectionGuard: boolean | undefined;
	var __absoluteEntryWatcherStarted: boolean | undefined;
	/** Pinned React module from initial devBuild — used to detect and bridge
	 *  duplicate React instances after bun install invalidates the module cache. */
	var __reactModuleRef: unknown;
	var __depVendorPaths: Record<string, string> | undefined;
	var __angularVendorSpecifiers: string[] | undefined;
	var __transformCache:
		| Map<string, { content: string; imports: string[]; mtime: number }>
		| undefined;
	var __transformDependencies: Map<string, string[]> | undefined;
	var __transformImporters: Map<string, Set<string>> | undefined;
	/** The dev module server handler and its last transform failure per
	 *  file. On globalThis so every instance of moduleServer.ts reaches them,
	 *  including one re-evaluated by a `bun --hot` reload that failed. */
	var __absoluteModuleServer:
		import('../src/dev/moduleServer').ModuleServerHandler | undefined;
	var __absoluteTransformErrors:
		| Map<string, import('../src/dev/moduleServer').TransformError>
		| undefined;
	/** Virtual `.svelte.css` modules (css:'external' compile output) served by
	 *  the dev moduleServer. On globalThis so it survives `bun --hot`
	 *  server re-evaluation alongside the transform cache — cached Svelte
	 *  transforms import these URLs, so the registry must outlive the module. */
	var __svelteExternalCss: Map<string, string> | undefined;
	var __transformInvalidationVersions: Map<string, number> | undefined;
	var __hmrDevResult:
		| {
				hmrState: import('../src/dev/clientManager').HMRState;
				manifest: Record<string, string>;
				conventions?: import('./conventions').ConventionsMap;
		  }
		| undefined;
	/** Live `Bun.serve` instance captured by the `networking` plugin on
	 *  first listen. Subsequent re-evaluations of the entry (Path B
	 *  framework-owned backend HMR — see ABSOLUTE_CONFIG_TOGGLE_LIMITATION.md)
	 *  detect this and call `.reload({ fetch })` on the existing server
	 *  instead of re-binding the port. Stays unset outside dev. */
	var __absoluteBunServer: import('bun').Server | null | undefined;
	/** Angular change detection mode for this process, set by the build
	 *  and by `installAngularZoneRuntime` (src/angular/zoneRuntime.ts). */
	var __absoluteAngularChangeDetection:
		import('./build').AngularChangeDetection | undefined;
	/** "Building…" placeholder bound by the dev bootstrap before the entry
	 *  is imported; released by `networking` right before the real listen.
	 *  See `src/dev/earlyListener.ts`. */
	var __absoluteEarlyListener:
		import('../src/dev/earlyListener').EarlyListener | undefined;
	var __absoluteEarlyListenerServeGuard: boolean | undefined;
	/** Parent-owned hand-off (see `src/dev/earlyListener.ts`): the CLI holds
	 *  the "Building…" placeholder, so this child skips its own, binds the
	 *  real server with `reusePort` and reports the bind back exactly once. */
	var __absoluteParentPortHandoffGuard: boolean | undefined;
	var __absoluteParentHandoffSignalled: boolean | undefined;
	/** Label of the boot step currently running (shown on the placeholder
	 *  page). See `src/dev/bootLifecycle.ts`. */
	var __absoluteBootPhase: string | undefined;
	/** Shared dev-boot timeline origin (epoch ms of the CLI process start)
	 *  and marks, filled by `src/utils/bootTimeline.ts`. On globalThis
	 *  because the CLI, the dev bootstrap and the framework runtime are
	 *  three separate bundles with no shared module state. */
	var __absoluteBootOrigin: number | undefined;
	var __absoluteBootMarks:
		Array<import('../src/utils/bootTimeline').BootMark> | undefined;
	var __absoluteBootMarksAdopted: boolean | undefined;
	/** In-flight `prepare()` started by the dev bootstrap before the user's
	 *  server entry finished importing (`startDevPrebuild`). The user's own
	 *  `prepare()` call joins this promise. */
	var __absoluteDevPrepare:
		| {
				claimed: boolean;
				key: string;
				promise: Promise<import('../src/core/prepare').PrepareResult>;
		  }
		| undefined;
	/** Dev-server activity counters (`src/dev/devActivity.ts`) — the
	 *  "is the server busy?" signal the idle prewarm scheduler pauses on. */
	var __absoluteDevActivity:
		| {
				inFlight: number;
				lastStartedAt: number;
				lastFinishedAt: number;
		  }
		| undefined;
	/** Boot work deferred until the server is serving real traffic. */
	var __absoluteDeferredBootTasks:
		Array<() => void | Promise<void>> | undefined;
	var __absoluteDeferredBootTasksRan: boolean | undefined;

	/** Dev-only request inspector ring buffer, filled by the global
	 *  request/afterResponse hooks in `requestInspector` and served at
	 *  `/__absolute/requests` for `absolute inspect`. On globalThis so it
	 *  survives Path B server-entry HMR. Stays unset outside dev. */
	var __absoluteRequestLog: import('./cli').RequestRecord[] | undefined;

	/* Client-side globals (Window extensions for HMR) */
	interface Window {
		/** The URL prefix the page is served under, when the server has a base
		 *  path (`ABSOLUTE_BASE_PATH`). */
		__ABSOLUTE_BASE_PATH__?: string;
		$RefreshReg$?: (type: unknown, id: string) => void;
		$RefreshRuntime$?: {
			createSignatureFunctionForTransform: () => (
				type: unknown
			) => unknown;
			/** In the runtime, missing from its type declarations. */
			getFamilyByType?: (
				type: unknown
			) => { current: unknown } | undefined;
			injectIntoGlobalHook: (win: Window) => void;
			performReactRefresh: () => void;
			register: (type: unknown, id: string) => void;
		};
		$RefreshSig$?: () => (type: unknown) => unknown;
		__HMR_FRAMEWORK__?: string;
		__HMR_MANIFEST__?: Record<string, string>;
		__HMR_MODULE_UPDATES__?: Array<unknown>;
		__HMR_MODULE_VERSIONS__?: Record<string, number>;
		/** File name of the static (HTML/HTMX) page this document was built
		 *  from, so html-update / htmx-update for other pages are ignored. */
		__HMR_PAGE__?: string;
		__HMR_PRESERVED_STATE__?: Record<string, unknown>;
		__HMR_SERVER_VERSIONS__?: Record<string, number>;
		__HMR_UPDATE_COUNT__?: number;
		__HMR_WS__?: WebSocket;
		__ABS_HMR_TARGET__?: import('./messages').HMRClientTarget;
		__ABS_HMR_LAST_APPLY__?: {
			clientMs: number;
			duration: number;
			kind?: import('./messages').HMRApplyKind;
			outcome: import('./messages').HMRApplyOutcome;
			serverMs: number;
			/** The file the update came from, when the message named one. A
			 *  timing with no file is hard to attribute when several
			 *  updates land together. */
			source?: string;
			target: import('./messages').HMRClientTarget;
			updateId?: number;
		};
		__ABS_HMR_APPLIES__?: NonNullable<Window['__ABS_HMR_LAST_APPLY__']>[];
		__ERROR_BOUNDARY__?: { reset: () => void };
		__INITIAL_PROPS__?: Record<string, unknown>;
		/** `useServerData` results the Vue page handler serialized for
		 *  hydration. Entries are removed as components read them. */
		__ABSOLUTE_SERVER_DATA__?: Record<
			string,
			import('./vue').ServerDataEntry
		>;
		/** App-level state a Vue page's `setupApp` handed over with
		 *  `transferState`, read back by `restoredState` before mount —
		 *  a Pinia store's values, most often. */
		__ABSOLUTE_APP_STATE__?: Record<string, unknown>;
		__ABSOLUTE_PAGE_RENDER_MODE__?: 'client' | 'hydrate';
		__ABS_REACT_REMOUNT__?: (module: Record<string, unknown>) => void;
		__REACT_COMPONENT_KEY__?: string;
		__REACT_ROOT__?: { render: (element: unknown) => void };
		/** Gives the mounted page new props without unmounting it
		 *  (client/refreshInPlace.ts). Returns `false` when it could not. */
		__ABSOLUTE_PAGE_READY__?: Promise<void>;
		__ABSOLUTE_PAGE_UPDATE__?: ((
			props: Record<string, unknown>
		) => boolean) & {
			/** The address of the client entry that registered it. */
			index?: string;
		};
		__SVELTE_COMPONENT__?: Record<string, unknown>;
		__ABS_SVELTE_ISLAND_HTML__?: Record<string, string>;
		__SVELTE_UNMOUNT__?: () => void;
		__SVELTE_REMOUNT__?: (props: Record<string, unknown>) => void;
		__ANGULAR_APP__?: {
			destroy: () => void;
			tick: () => void;
			whenStable: () => Promise<void>;
		} | null;
		__HMR_SKIP_HYDRATION__?: boolean;
		__HMR_NEW_PAGE_CLASS__?: unknown;
		__NG_REPLACE_METADATA__?: (...args: unknown[]) => void;
		__ANGULAR_HMR__?: {
			register: (id: string, ctor: unknown) => void;
			applyUpdate: (id: string, newCtor: unknown) => boolean;
			refresh: () => void;
			getStats: () => { componentCount: number; updateCount: number };
			getRegistry: () => Map<
				string,
				{
					liveCtor: unknown;
					id: string;
					registeredAt: number;
					updateCount: number;
				}
			>;
			recordPageExports: (
				sourceId: string,
				routes: unknown,
				providers: unknown
			) => void;
			hasPageExportsChanged: (sourceId: string) => boolean;
		};
		__VUE_APP__?:
			| ({
					unmount: () => void;
					_instance?: import('./vue').VueComponentInstance;
			  } & Record<string, unknown>)
			| null;
		__VUE_HMR_COMPONENTS__?: Record<string, unknown>;
		__VUE_HMR_RUNTIME__?: {
			createRecord: (id: string, component: unknown) => void;
			reload: (id: string, component: unknown) => void;
			rerender: (id: string, render: unknown) => void;
		};
		__REFRESH_BUFFER__?: Array<[unknown, string]>;
		htmx?: { process: (element: HTMLElement | Document) => void };
		__ABS_SLOT_CONSUMERS__?: Record<
			string,
			((payload: unknown) => boolean | void) | undefined
		>;
		__ABS_SLOT_ENQUEUE__?: (id: string, payload: unknown) => void;
		__ABS_SLOT_FLUSH__?: () => void;
		__ABS_SLOT_HYDRATION_PENDING__?: boolean;
		__ABS_SLOT_PENDING__?: Record<string, unknown>;
		__ABS_SLOT_RUNTIME__?: boolean;
		__ABS_ANGULAR_ISLAND_APPS__?: unknown[];
		__ABS_SERVER_ISLAND_HTML__?: Map<
			string,
			Array<{ attributes: Record<string, string>; innerHTML: string }>
		>;
		/** Dev only: re-mounts the islands on this page that render a
		 *  rebuilt island bundle. Installed by the island runtime, called by
		 *  the HMR client; resolves false when an island could not be swapped
		 *  in place (the client then reloads). */
		__ABS_ISLAND_HMR__?: (
			updates: Array<{
				component: string;
				framework: string;
				modulePath: string;
				/** The island's rebuilt stylesheet, swapped in for the
				 *  one the page links. */
				stylePath?: string;
			}>
		) => Promise<boolean>;
	}

	/**
	 * Platform-native island element for HTML and HTMX host pages.
	 *
	 * Attributes:
	 * - `framework`: one of `react`, `svelte`, `vue`, or `angular`
	 * - `component`: the registry component name to render
	 * - `hydrate`: one of `load`, `idle`, `visible`, or `never`
	 * - `props`: JSON-serialized props payload
	 */
	interface AbsoluteIslandElement extends HTMLElement {
		component: string;
		framework: 'react' | 'svelte' | 'vue' | 'angular';
		hydrate?: 'load' | 'idle' | 'visible' | 'never';
		props: string;
	}

	interface HTMLElementTagNameMap {
		'absolute-island': AbsoluteIslandElement;
	}
}

export {};
