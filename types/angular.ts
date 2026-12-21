export type AngularDeps = {
	APP_BASE_HREF: typeof import('@angular/common').APP_BASE_HREF;
	/** With `PlatformState`, lets a render hand its HTML back the moment
	 *  it is serialized rather than after Angular's platform teardown —
	 *  see `renderAngularApp`. Optional: without them the render simply
	 *  waits for `renderApplication`, as it always did. */
	BEFORE_APP_SERIALIZED?: typeof import('@angular/platform-server').BEFORE_APP_SERIALIZED;
	bootstrapApplication: typeof import('@angular/platform-browser').bootstrapApplication;
	Component: typeof import('@angular/core').Component;
	DomSanitizer: typeof import('@angular/platform-browser').DomSanitizer;
	ENVIRONMENT_INITIALIZER: typeof import('@angular/core').ENVIRONMENT_INITIALIZER;
	inject: typeof import('@angular/core').inject;
	InjectionToken: typeof import('@angular/core').InjectionToken;
	NgComponentOutlet: typeof import('@angular/common').NgComponentOutlet;
	PlatformState?: typeof import('@angular/platform-server').PlatformState;
	provideClientHydration: typeof import('@angular/platform-browser').provideClientHydration;
	/** Replays events a visitor fired before hydration finished. Passed to
	 *  `provideClientHydration` on both the server and the client. */
	withEventReplay: typeof import('@angular/platform-browser').withEventReplay;
	withIncrementalHydration: typeof import('@angular/platform-browser').withIncrementalHydration;
	withI18nSupport: typeof import('@angular/platform-browser').withI18nSupport;
	provideServerRendering: typeof import('@angular/platform-server').provideServerRendering;
	CSP_NONCE: typeof import('@angular/core').CSP_NONCE;
	provideZoneChangeDetection: typeof import('@angular/core').provideZoneChangeDetection;
	provideZonelessChangeDetection: typeof import('@angular/core').provideZonelessChangeDetection;
	reflectComponentType: typeof import('@angular/core').reflectComponentType;
	renderApplication: typeof import('@angular/platform-server').renderApplication;
	REQUEST: typeof import('@angular/core').REQUEST;
	REQUEST_CONTEXT: typeof import('@angular/core').REQUEST_CONTEXT;
	RESPONSE_INIT: typeof import('@angular/core').RESPONSE_INIT;
	Sanitizer: typeof import('@angular/core').Sanitizer;
	SecurityContext: typeof import('@angular/core').SecurityContext;
	withHttpTransferCacheOptions: typeof import('@angular/platform-browser').withHttpTransferCacheOptions;
};

/**
 * Cached render data per route. The `headTag` is captured once when
 * the page module is registered so subsequent renders skip the
 * filesystem read. The `requestContext` is the per-request payload
 * the backend handler passed under `requestContext`, kept for HMR
 * replay.
 */
export type CachedRouteData = {
	requestContext: unknown;
	headTag: string;
};

/**
 * One entry in the build-emitted route-mounts map. The SSR handler
 * tests each request URL against `pattern` and uses the matching
 * `basePath` as `APP_BASE_HREF` so sub-router pages (mounted at
 * `/portal/*`, `/admin/*`, etc.) get the right router base without
 * the page explicitly overriding it.
 */
export type AngularRouteMount = {
	pattern: RegExp;
	basePath: string;
};

/** `Bun.Transpiler` options plus `sourcemap`, which Bun's published typings
 *  declare without the value that makes `transformSync` return a map. */
export type AngularJitTranspilerOptions = ConstructorParameters<
	typeof Bun.Transpiler
>[0] & { sourcemap?: 'inline' };

/** A source map as `splitInlineSourcemap` reads it; null when there is none. */
export type AngularJitSourceMap = ReturnType<
	typeof import('../src/build/chainInlineSourcemaps').splitInlineSourcemap
>['map'];

/** One transpiled Angular file before it is written. */
export type AngularJitOutput = {
	/** Transpiled JavaScript, without a source map comment. */
	code: string;
	/** The file as it is on disk, which the map has to name lines of. */
	diskSource: string;
	/** Map from `code` to `transformInput`; null when none was emitted. */
	map: AngularJitSourceMap;
	sourcePath: string;
	targetPath: string;
	/** What the transpiler was given: `diskSource` after resource inlining. */
	transformInput: string;
};
