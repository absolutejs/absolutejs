/* Opt-in zone.js change detection for Angular pages
 * (`angular: { changeDetection: 'zone' }` in absolute.config.ts).
 *
 * zone.js replaces the process-wide `Promise` with `ZoneAwarePromise`.
 * Several Bun APIs accept only a native Promise from a callback and
 * mishandle any other thenable, silently or with a misleading error
 * (measured with zone.js 0.16.2 on Bun 1.4.4):
 *
 * - `Bun.serve` `fetch`, `error` and `routes` handlers: a ZoneAwarePromise
 *   (which Elysia returns for every async route once `Promise` is patched)
 *   is rejected with "Expected a Response object" and the client gets
 *   Bun's 200 "Welcome to Bun!" page.
 * - `Bun.build` and `Bun.plugin` `onResolve`/`onLoad` callbacks: "Could not
 *   resolve" and "onLoad plugins must return an object with contents".
 *   `Bun.plugin` (runtime plugins) cannot be wrapped: the property is
 *   neither writable nor configurable. Its callbacks must be `async`
 *   functions or return plain values in zone mode; the framework's own do.
 * - `HTMLRewriter` handlers: the returned promise is not awaited, so the
 *   handler's change is dropped from the output.
 *
 * Callbacks written as `async` functions return native promises and were
 * never affected; a plain function returning `Promise.resolve(…)`,
 * `Promise.all(…)` or `new Promise(…)` is. So installing zone.js on the
 * server also wraps each of these to adopt a thenable into a native
 * promise. Checked and unaffected: `Bun.serve` websocket handlers,
 * `ReadableStream`/`TransformStream` sources, `Bun.spawn`, `bun:sqlite`,
 * `Bun.file`, `onStart`.
 *
 * The reverse also breaks: an `async` function's result is a native
 * promise, so `result instanceof Promise` is false once `Promise` is
 * ZoneAwarePromise. Svelte's server renderer makes that check, and an
 * island using `await` rendered empty. `instanceof` is widened to accept
 * native promises as well.
 *
 * The mode lives on globalThis: the build, the dev runtime and the
 * production server load this module from different bundles. */
import type { AngularChangeDetection } from '../../types/build';

const ZONE_NODE_SPECIFIER = 'zone.js/node';
const MISSING_ZONE_MESSAGE =
	'angular.changeDetection is "zone" but zone.js could not be loaded. Install it in your app: absolute add angular --zone, or bun add zone.js@~0.16.0.';

export const isAngularZoneMode = () =>
	globalThis.__absoluteAngularChangeDetection === 'zone';

export const setAngularChangeDetection = (
	mode: AngularChangeDetection | undefined
) => {
	globalThis.__absoluteAngularChangeDetection = mode ?? 'zoneless';
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const adoptIntoNativePromise = (
	NativePromise: PromiseConstructor,
	value: unknown
) => {
	if (value instanceof NativePromise || !isRecord(value)) return value;
	const { then } = value;
	if (typeof then !== 'function') return value;

	return new NativePromise((resolve, reject) => {
		Reflect.apply(then, value, [resolve, reject]);
	});
};

const wrapHandler = (NativePromise: PromiseConstructor, handler: unknown) => {
	if (typeof handler !== 'function') return handler;

	return function nativePromiseHandler(this: unknown, ...args: unknown[]) {
		return adoptIntoNativePromise(
			NativePromise,
			Reflect.apply(handler, this, args)
		);
	};
};

// A route value is a Response/Blob (served as-is), a handler, or a
// `{ GET: handler, POST: handler }` method map.
const wrapRoute = (NativePromise: PromiseConstructor, route: unknown) => {
	if (typeof route === 'function') return wrapHandler(NativePromise, route);
	if (!isRecord(route) || route instanceof Response || route instanceof Blob)
		return route;

	return Object.fromEntries(
		Object.entries(route).map(([method, handler]) => [
			method,
			wrapHandler(NativePromise, handler)
		])
	);
};

const wrapServeOptions = (
	NativePromise: PromiseConstructor,
	options: unknown
) => {
	if (!isRecord(options)) return options;
	const wrapped: Record<string, unknown> = { ...options };
	if (options.fetch)
		wrapped.fetch = wrapHandler(NativePromise, options.fetch);
	if (options.error)
		wrapped.error = wrapHandler(NativePromise, options.error);
	if (isRecord(options.routes))
		wrapped.routes = Object.fromEntries(
			Object.entries(options.routes).map(([path, route]) => [
				path,
				wrapRoute(NativePromise, route)
			])
		);

	return wrapped;
};

const wrapServerReload = (
	NativePromise: PromiseConstructor,
	server: unknown
) => {
	if (!isRecord(server)) return;
	const { reload } = server;
	if (typeof reload !== 'function') return;
	Reflect.set(server, 'reload', (options: unknown) =>
		Reflect.apply(reload, server, [
			wrapServeOptions(NativePromise, options)
		])
	);
};

const patchBunServe = (NativePromise: PromiseConstructor) => {
	const originalServe = Bun.serve;
	Reflect.set(Bun, 'serve', (options: unknown) => {
		const server: unknown = Reflect.apply(originalServe, Bun, [
			wrapServeOptions(NativePromise, options)
		]);
		wrapServerReload(NativePromise, server);

		return server;
	});
	// A dev server bound before prepare() ran (backend HMR re-evaluation)
	// keeps its socket; wrap the reload it will receive.
	wrapServerReload(NativePromise, globalThis.__absoluteBunServer);
};

/* A plugin builder whose `onResolve` and `onLoad` adopt what their
 * callbacks return; everything else is the builder's own. */
const wrapPluginBuilder = (
	NativePromise: PromiseConstructor,
	builder: unknown
) => {
	if (!isRecord(builder)) return builder;

	return new Proxy(builder, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key);
			if (typeof value !== 'function') return value;
			if (key !== 'onResolve' && key !== 'onLoad')
				return (...args: unknown[]) =>
					Reflect.apply(value, target, args);

			return (options: unknown, callback: unknown) =>
				Reflect.apply(value, target, [
					options,
					wrapHandler(NativePromise, callback)
				]);
		}
	});
};

const wrapPlugin = (NativePromise: PromiseConstructor, plugin: unknown) => {
	if (!isRecord(plugin) || typeof plugin.setup !== 'function') return plugin;
	const { setup } = plugin;

	return {
		...plugin,
		setup: (builder: unknown) =>
			Reflect.apply(setup, plugin, [
				wrapPluginBuilder(NativePromise, builder)
			])
	};
};

const patchBunBuild = (NativePromise: PromiseConstructor) => {
	const originalBuild = Bun.build;
	Reflect.set(Bun, 'build', (options: unknown) => {
		if (!isRecord(options) || !Array.isArray(options.plugins))
			return Reflect.apply(originalBuild, Bun, [options]);

		return Reflect.apply(originalBuild, Bun, [
			{
				...options,
				plugins: options.plugins.map((plugin: unknown) =>
					wrapPlugin(NativePromise, plugin)
				)
			}
		]);
	});
};

const ELEMENT_HANDLER_KEYS = ['element', 'comments', 'text'];
const DOCUMENT_HANDLER_KEYS = ['doctype', 'comments', 'text', 'end'];

/* The handler methods (own or inherited, as on a class instance), each
 * called with the handlers object as `this` and its result adopted. */
const wrapRewriterHandlers = (
	NativePromise: PromiseConstructor,
	handlers: unknown,
	keys: string[]
) => {
	if (!isRecord(handlers)) return handlers;

	return Object.fromEntries(
		keys.flatMap((key) => {
			const handler = Reflect.get(handlers, key);
			if (typeof handler !== 'function') return [];

			return [
				[
					key,
					(...args: unknown[]) =>
						adoptIntoNativePromise(
							NativePromise,
							Reflect.apply(handler, handlers, args)
						)
				]
			];
		})
	);
};

const patchHtmlRewriter = (NativePromise: PromiseConstructor) => {
	const { prototype } = HTMLRewriter;
	const { on: originalOn, onDocument: originalOnDocument } = prototype;
	Reflect.set(
		prototype,
		'on',
		function on_(this: HTMLRewriter, selector: string, handlers: unknown) {
			return Reflect.apply(originalOn, this, [
				selector,
				wrapRewriterHandlers(
					NativePromise,
					handlers,
					ELEMENT_HANDLER_KEYS
				)
			]);
		}
	);
	Reflect.set(
		prototype,
		'onDocument',
		function onDocument_(this: HTMLRewriter, handlers: unknown) {
			return Reflect.apply(originalOnDocument, this, [
				wrapRewriterHandlers(
					NativePromise,
					handlers,
					DOCUMENT_HANDLER_KEYS
				)
			]);
		}
	);
};

/* zone.js's own `instanceof ZoneAwarePromise` checks stay correct with
 * this: its resolver also requires its internal state symbol, and the
 * rest only ever see its own instances. */
const widenPromiseInstanceof = (NativePromise: PromiseConstructor) => {
	const zoneAware = globalThis.Promise;
	if (zoneAware === NativePromise) return;
	const ownCheck = Function.prototype[Symbol.hasInstance];
	Object.defineProperty(zoneAware, Symbol.hasInstance, {
		configurable: true,
		value: (value: unknown) =>
			Reflect.apply(ownCheck, zoneAware, [value]) === true ||
			value instanceof NativePromise
	});
};

let installation: Promise<void> | null = null;

const isPromiseConstructor = (value: unknown): value is PromiseConstructor =>
	typeof value === 'function';

const install = async () => {
	setAngularChangeDetection('zone');
	// zone.js keeps the native Promise under this symbol when the app
	// already imported it itself.
	const savedNative: unknown = Reflect.get(
		globalThis,
		'__zone_symbol__Promise'
	);
	const NativePromise = isPromiseConstructor(savedNative)
		? savedNative
		: globalThis.Promise;
	try {
		// Resolved from the app's node_modules at runtime (zone.js is an
		// optional peer), never bundled into the framework.
		await import(ZONE_NODE_SPECIFIER);
	} catch (error) {
		throw new Error(MISSING_ZONE_MESSAGE, { cause: error });
	}
	patchBunServe(NativePromise);
	patchBunBuild(NativePromise);
	patchHtmlRewriter(NativePromise);
	widenPromiseInstanceof(NativePromise);
};

/** Load zone.js into the server process once, before the app listens. */
export const installAngularZoneRuntime = () => {
	installation ??= install();

	return installation;
};
