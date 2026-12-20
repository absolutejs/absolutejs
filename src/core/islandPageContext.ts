import { escapeScriptContent } from '../utils/escapeScriptContent';
import { nonceAttr } from '../utils/cspNonceRef';
import { isProductionRuntime } from '../utils/runtimeMode';
import { logWarn } from '../utils/logger';
import { blurPlaceholdersForHtml } from '../build/blurPlaceholders';
import { currentBlurPlaceholders } from './blurRegistry';
import {
	isServerDataCollector,
	serializeServerDataScript
} from '../vue/serverDataPayload';
import { peekVueIslandServerData } from './requestContext';
import {
	getIslandBootstrapPath,
	getIslandStyleManifestEntries,
	getIslandStyleManifestKey
} from './islandManifest';
import type { IslandFramework } from '../../types/island';

const ISLAND_MARKER = 'data-island="true"';
/* A deferred island's placeholder (deferredIslands.ts): the island arrives
 * after the page, and needs the runtime and its stylesheet all the same. */
const DEFERRED_ISLAND_MARKER = 'data-absolute-defer';
const hasIslandMarker = (html: string) =>
	html.includes(ISLAND_MARKER) || html.includes(DEFERRED_ISLAND_MARKER);
const MANIFEST_MARKER = '__ABSOLUTE_MANIFEST__';
const ISLAND_STATE_MARKER = '__ABS_ISLAND_STATE__';
const CLOSING_HEAD_TAG = '</head>';

declare global {
	var __absoluteManifest: Record<string, string> | undefined;
	var __ABS_ISLAND_STATE__:
		Record<string, Record<string, unknown>> | undefined;
}

let warnedMissingBootstrap = false;

/* A page with island markers and no bootstrap in the manifest renders its
 * islands but never hydrates them. Say so once per process outside
 * production instead of failing silently. */
const warnIfBootstrapMissing = (manifest: Record<string, string>) => {
	if (warnedMissingBootstrap || getIslandBootstrapPath(manifest)) return;
	if (isProductionRuntime()) return;
	warnedMissingBootstrap = true;
	logWarn(
		'A page contains islands, but the build manifest has no islands bootstrap, so they will render without hydrating. Set `islands.registry` in absolute.config.ts (a default bootstrap is generated from it) or point `islands.bootstrap` at a file that calls startIslands().'
	);
};

/** @internal Test hook: lets each test observe the one-time warning. */
export const resetIslandBootstrapWarning = () => {
	warnedMissingBootstrap = false;
};

const MANIFEST_BUILD_DIR_KEY = Symbol.for('absolutejs.islandManifestBuildDir');

/* One value per process: dist/index.js and each framework entry
 * (dist/react/index.js, dist/svelte/index.js, ...) carry their own copy of
 * this module, and a production server bundle can inline several of them.
 * prepare() sets the build directory through one copy while a page handler
 * injects the manifest through another, so the value lives on globalThis. */
const getManifestBuildDir = () => {
	const value: unknown = Reflect.get(globalThis, MANIFEST_BUILD_DIR_KEY);

	return typeof value === 'string' ? value : undefined;
};

const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]|^\\\\/;

const withTrailingSlash = (path: string) =>
	path.endsWith('/') ? path : `${path}/`;

const currentWorkingRoot = () => {
	try {
		return withTrailingSlash(process.cwd().replaceAll('\\', '/'));
	} catch {
		return undefined;
	}
};

/* The build manifest also maps SSR pages and server bundles to absolute
 * paths on the server's disk (the server imports them from there). Those
 * entries mean nothing to a browser and would publish the server's file
 * layout in every page with islands, so only web paths are sent. Browser
 * entries are root-relative URLs such as `/react/pages/Foo.abc.js`; a value
 * is a server path when it is a Windows path or sits inside the build
 * directory or the project root. The project-root check keeps the filter
 * working even if the build directory was never recorded. */
const isServerFilePath = (value: string) => {
	if (WINDOWS_ABSOLUTE_PATH.test(value)) return true;
	const buildDir = getManifestBuildDir();
	if (buildDir && value.startsWith(withTrailingSlash(buildDir))) return true;
	const root = currentWorkingRoot();
	if (root && root !== '/' && value.startsWith(root)) return true;

	return false;
};

/** The part of the build manifest a browser may see. */
export const toBrowserManifest = (manifest: Record<string, string>) => {
	const browserManifest: Record<string, string> = {};
	for (const [key, value] of Object.entries(manifest)) {
		if (typeof value !== 'string' || isServerFilePath(value)) continue;
		browserManifest[key] = value;
	}

	return browserManifest;
};

const ISLAND_MARKER_TAG =
	/<[^>]*\b(?:data-island="true"|data-absolute-defer\b)[^>]*>/g;
const ISLAND_FRAMEWORKS: readonly IslandFramework[] = [
	'react',
	'svelte',
	'vue',
	'angular'
];

const readMarkerAttribute = (tag: string, name: string) =>
	new RegExp(`\\b${name}="([^"]*)"`)
		.exec(tag)?.[1]
		?.replaceAll('&quot;', '"')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&amp;', '&');

const toIslandFramework = (value: string | undefined) =>
	ISLAND_FRAMEWORKS.find((framework) => framework === value);

/* Manifest keys of the stylesheets of the islands an HTML document renders,
 * read from its island markers. */
const collectRenderedIslandStyleKeys = (html: string) => {
	const keys = new Set<string>();
	for (const [tag] of html.matchAll(ISLAND_MARKER_TAG)) {
		const framework = toIslandFramework(
			readMarkerAttribute(tag, 'data-framework')
		);
		const component = readMarkerAttribute(tag, 'data-component');
		if (framework && component)
			keys.add(getIslandStyleManifestKey(framework, component));
	}

	return keys;
};

/* An island's styles (Svelte/Vue component styles, CSS it imports) are
 * built into its own stylesheet; link it with the request's nonce, so the
 * server-rendered island is styled on first paint and no framework runtime
 * injects an inline <style> a nonce-based CSP would block.
 *
 * A whole document (HTML, HTMX, Svelte, Angular and Vue pages) links, in
 * its head, the stylesheets of the islands it renders, read from its
 * markers. A streamed page's head is written before its body exists, so
 * it links none here: its Island components render each stylesheet next
 * to the island instead (React as a hoisted stylesheet resource, Vue's
 * streamed render as a link before the island). */
const buildIslandStyleLinks = (
	manifest: Record<string, string>,
	html?: string
) => {
	if (html === undefined) return '';
	const renderedKeys = collectRenderedIslandStyleKeys(html);

	return getIslandStyleManifestEntries(manifest)
		.filter(([key]) => renderedKeys.has(key))
		.filter(([, href]) => !html.includes(`href="${href}"`))
		.map(
			([key, href]) =>
				`<link rel="stylesheet" href="${href}" data-island-style="${key}"${nonceAttr()}>`
		)
		.join('');
};

/** The framework whose page renders the islands, when its own root
 *  hydrates the whole document (React). */
export type IslandHost = 'react';

/* Dev only, and before the islands bootstrap: a stand-in for React's
 * DevTools hook that remembers each React renderer that registers.
 *
 * The bootstrap imports React DOM, and on a React page it can run before
 * the page's own script: the page's module graph comes from the dev module
 * server and often arrives later. React DOM registers with the DevTools
 * hook once, while it loads; with no hook there yet it never registers,
 * and the Fast Refresh runtime the page installs afterwards finds no
 * renderer to refresh, so every edit to the page is a silent no-op. With
 * this stand-in React DOM registers here, and the Fast Refresh runtime
 * picks the renderer up from `renderers` when it installs (a real DevTools
 * hook, when the extension is there, does the same). */
const REACT_HOOK_STAND_IN =
	'if(!window.__REACT_DEVTOOLS_GLOBAL_HOOK__){var n=0;' +
	'window.__REACT_DEVTOOLS_GLOBAL_HOOK__={renderers:new Map(),supportsFiber:true,' +
	'inject:function(r){n+=1;this.renderers.set(n,r);return n},' +
	'onScheduleFiberRoot:function(){},onCommitFiberRoot:function(){},onCommitFiberUnmount:function(){}}}';

const buildIslandsHeadMarkup = (
	manifest: Record<string, string>,
	html?: string,
	host?: IslandHost
) => {
	const styleLinks = buildIslandStyleLinks(manifest, html);
	const manifestScript = `<script${nonceAttr()}>window.__ABSOLUTE_MANIFEST__ = ${escapeScriptContent(JSON.stringify(toBrowserManifest(manifest)))}</script>`;
	/* Only the blurs this page's own images need. The browser manifest
	 * above ships the whole app's entries; doing that here would put 255
	 * bytes times every image in the project into every page, for images
	 * most pages never show. Written to the same global the components
	 * read on the server, so hydration recomputes the same style instead
	 * of stripping the placeholder the server just painted. */
	const blurScript = blurScriptFor(html);
	// The island runtime waits for a React page's root before it hydrates
	// any island (see startIslands in client/islandRuntime.ts).
	const hostAssignment = host
		? `;window.__ABS_ISLAND_HOST__ = ${JSON.stringify(host)}`
		: '';
	const islandStateScript = `<script${nonceAttr()}>window.__ABS_ISLAND_STATE__ = ${escapeScriptContent(JSON.stringify(globalThis.__ABS_ISLAND_STATE__ ?? {}))}${hostAssignment}</script>`;
	const reactHookScript = isProductionRuntime()
		? ''
		: `<script${nonceAttr()}>${REACT_HOOK_STAND_IN}</script>`;
	const bootstrapPath = getIslandBootstrapPath(manifest);
	const bootstrapScript = bootstrapPath
		? `<script${nonceAttr()} type="module" src="${bootstrapPath}"></script>`
		: '';
	/* `useServerData` results from Vue islands rendered on this page.
	 * Written to the same global a Vue PAGE writes, because the browser
	 * build of the hook reads exactly one place — so an island on a React
	 * or HTML page hydrates with its data instead of fetching it again.
	 * Empty for a page with no Vue islands, or none that load data. */
	const vueIslandDataScript = vueIslandServerDataScript();

	return `${styleLinks}${manifestScript}${blurScript}${islandStateScript}${vueIslandDataScript}${reactHookScript}${bootstrapScript}`;
};

/* Reads what the island renders collected for this request. A Vue page
 * serializes its own payload in its page handler; this is the island
 * path, which had none. */
const vueIslandServerDataScript = () => {
	const collector = peekVueIslandServerData();

	return isServerDataCollector(collector)
		? serializeServerDataScript(collector)
		: '';
};

const injectHeadMarkup = (html: string, markup: string) => {
	const closingHeadIndex = html.indexOf('</head>');
	if (closingHeadIndex >= 0) {
		return `${html.slice(0, closingHeadIndex)}${markup}${html.slice(closingHeadIndex)}`;
	}

	const openingBodyIndex = html.indexOf('<body');
	if (openingBodyIndex >= 0) {
		const bodyStart = html.indexOf('>', openingBodyIndex);
		if (bodyStart >= 0) {
			return `${html.slice(0, openingBodyIndex)}<head>${markup}</head>${html.slice(openingBodyIndex)}`;
		}
	}

	return `<!DOCTYPE html><html><head>${markup}</head><body>${html}</body></html>`;
};

const streamChunkToString = (
	value: string | Uint8Array,
	decoder: TextDecoder
) =>
	typeof value === 'string' ? value : decoder.decode(value, { stream: true });

const flushSafePendingText = (
	controller: ReadableStreamDefaultController<Uint8Array>,
	encoder: TextEncoder,
	pending: string,
	lookbehind: number
) => {
	if (pending.length <= lookbehind) {
		return pending;
	}

	const safeText = pending.slice(0, pending.length - lookbehind);
	controller.enqueue(encoder.encode(safeText));

	return pending.slice(-lookbehind);
};

const updateInjectedState = (
	consumed: { done: boolean; injected: boolean; pending: string },
	injected: boolean,
	pending: string
) => {
	if (consumed.done) {
		return { done: true, injected, pending };
	}

	return {
		done: false,
		injected: consumed.injected,
		pending: consumed.pending
	};
};

const readStreamChunk = async (
	reader: ReadableStreamDefaultReader<string | Uint8Array>
) => {
	const { done, value } = await reader.read();
	if (done || !value) {
		return { done, value: undefined };
	}

	return { done, value };
};

const pipeStreamWithHeadInjection = (
	stream: ReadableStream<string | Uint8Array>,
	markup: string
) => {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const lookbehind = CLOSING_HEAD_TAG.length - 1;
	const processPending = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		pending: string,
		injected: boolean
	) => {
		if (injected) {
			controller.enqueue(encoder.encode(pending));

			return { injected, pending: '' };
		}

		const headIndex = pending.indexOf(CLOSING_HEAD_TAG);
		if (headIndex >= 0) {
			const next = `${pending.slice(0, headIndex)}${markup}${pending.slice(headIndex)}`;
			controller.enqueue(encoder.encode(next));

			return { injected: true, pending: '' };
		}

		return {
			injected,
			pending: flushSafePendingText(
				controller,
				encoder,
				pending,
				lookbehind
			)
		};
	};
	const finishHeadInjectionStream = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		pending: string,
		injected: boolean
	) => {
		let finalPending = pending + decoder.decode();
		if (!injected) {
			finalPending = injectHeadMarkup(finalPending, markup);
		}
		if (finalPending.length > 0) {
			controller.enqueue(encoder.encode(finalPending));
		}
		controller.close();
	};
	const consumeHeadChunk = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		reader: ReadableStreamDefaultReader<string | Uint8Array>,
		pending: string,
		injected: boolean
	) => {
		const { done, value } = await readStreamChunk(reader);
		if (done || !value) {
			return { done, injected, pending };
		}

		const processed = processPending(
			controller,
			pending + streamChunkToString(value, decoder),
			injected
		);

		return {
			done,
			injected: processed.injected,
			pending: processed.pending
		};
	};
	const runHeadInjectionLoop = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		reader: ReadableStreamDefaultReader<string | Uint8Array>
	) => {
		const consumeNextHeadChunk = async (
			injected: boolean,
			pending: string
		) => {
			const consumed = await consumeHeadChunk(
				controller,
				reader,
				pending,
				injected
			);
			const nextState = updateInjectedState(consumed, injected, pending);
			if (nextState.done) {
				return { injected, pending };
			}

			return consumeNextHeadChunk(nextState.injected, nextState.pending);
		};

		return consumeNextHeadChunk(false, '');
	};

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			const reader = stream.getReader();

			try {
				const { injected, pending } = await runHeadInjectionLoop(
					controller,
					reader
				);
				finishHeadInjectionStream(controller, pending, injected);
			} catch (error) {
				controller.error(error);
			}
		}
	});
};

// `held` is the buffer kept from `</head>` onward once `sawHead` is true;
// `pending` is the not-yet-flushed text before `</head>`; `injected` flips on
// once the scripts have been emitted and the rest can stream straight through.
type IslandMarkerStreamState = {
	held: string;
	injected: boolean;
	pending: string;
	sawHead: boolean;
};

// Streaming injector for pages whose island presence isn't known up front.
// The manifest/state/bootstrap scripts must land in `<head>` — React 19
// tolerates hoistable elements (scripts/links/…) there during hydration, but
// injecting them inline in the body (e.g. just before the first island marker)
// makes them a sibling inside a host-React-rendered element, which breaks
// hydration with a structural mismatch. `</head>` is streamed before any body
// island, so we flush the head immediately, then hold from `</head>` onward
// until we can confirm whether the body actually contains an island. If it
// does, we inject right before the held `</head>`; if it doesn't, we flush the
// held content untouched so island-free pages don't pull in the runtime.
const pipeStreamWithIslandMarkerDetection = (
	stream: ReadableStream<string | Uint8Array>,
	markup: string,
	onIslandsDetected: () => void
) => {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const headLookbehind = CLOSING_HEAD_TAG.length - 1;

	const enqueue = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		text: string
	) => {
		if (text.length > 0) {
			controller.enqueue(encoder.encode(text));
		}
	};
	// From `</head>` onward: hold until an island marker confirms the page has
	// islands, then inject the scripts just before the held `</head>`.
	const processHolding = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		held: string
	) => {
		if (!hasIslandMarker(held)) {
			return { held, injected: false, pending: '', sawHead: true };
		}
		onIslandsDetected();
		enqueue(controller, `${markup}${held}`);

		return { held: '', injected: true, pending: '', sawHead: true };
	};
	// Before `</head>`: flush safe text and watch for the head close tag.
	const processHead = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		pending: string
	) => {
		const headIndex = pending.indexOf(CLOSING_HEAD_TAG);
		if (headIndex < 0) {
			return {
				held: '',
				injected: false,
				pending: flushSafePendingText(
					controller,
					encoder,
					pending,
					headLookbehind
				),
				sawHead: false
			};
		}
		enqueue(controller, pending.slice(0, headIndex));

		return processHolding(controller, pending.slice(headIndex));
	};
	const processChunk = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		state: IslandMarkerStreamState,
		chunk: string
	) => {
		if (state.injected) {
			enqueue(controller, chunk);

			return state;
		}
		if (!state.sawHead) {
			return processHead(controller, state.pending + chunk);
		}

		return processHolding(controller, state.held + chunk);
	};
	const finishMarkerStream = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		state: IslandMarkerStreamState
	) => {
		const tail = decoder.decode();
		// `injected` → tail only; `sawHead` (held, no islands) → flush as-is;
		// otherwise no `</head>` was ever seen, so pass the buffer through.
		const remainder = state.injected
			? tail
			: (state.sawHead ? state.held : state.pending) + tail;
		enqueue(controller, remainder);
		controller.close();
	};
	const runMarkerLoop = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		reader: ReadableStreamDefaultReader<string | Uint8Array>
	) => {
		const consumeNext = async (state: IslandMarkerStreamState) => {
			const { done, value } = await readStreamChunk(reader);
			if (done || !value) {
				return state;
			}

			return consumeNext(
				processChunk(
					controller,
					state,
					streamChunkToString(value, decoder)
				)
			);
		};

		return consumeNext({
			held: '',
			injected: false,
			pending: '',
			sawHead: false
		});
	};

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			const reader = stream.getReader();

			try {
				const finalState = await runMarkerLoop(controller, reader);
				finishMarkerStream(controller, finalState);
			} catch (error) {
				controller.error(error);
			}
		}
	});
};

export const htmlContainsIslands = (html: string) => hasIslandMarker(html);
/* The blurs this page's images need, assigned straight onto the symbol the
 * lookup reads, so no client bootstrap module is required for it. */
const blurScriptFor = (html: string | undefined) => {
	if (html === undefined) return '';
	const used = blurPlaceholdersForHtml(html, currentBlurPlaceholders());
	if (Object.keys(used).length === 0) return '';

	return `<script${nonceAttr()}>globalThis[Symbol.for('absolutejs.blurPlaceholders')] = ${escapeScriptContent(JSON.stringify(used))}</script>`;
};

export const injectIslandContextForClientRender = (
	html: string,
	host?: IslandHost
) => {
	const manifest = globalThis.__absoluteManifest;
	if (!manifest || !getIslandBootstrapPath(manifest)) return html;
	const styleLinks = getIslandStyleManifestEntries(manifest)
		.map(
			([key, href]) =>
				`<link rel="stylesheet" href="${href}" data-island-style="${key}"${nonceAttr()}>`
		)
		.join('');

	return injectHeadMarkup(
		html,
		`${styleLinks}${buildIslandsHeadMarkup(manifest, undefined, host)}`
	);
};
export const injectIslandPageContext = (
	html: string,
	options?: { hasIslands?: boolean }
) => {
	const manifest = globalThis.__absoluteManifest;
	const hasIslands = options?.hasIslands ?? htmlContainsIslands(html);
	if (!manifest || !hasIslands) {
		return html;
	}

	if (html.includes(MANIFEST_MARKER) || html.includes(ISLAND_STATE_MARKER)) {
		return html;
	}
	warnIfBootstrapMissing(manifest);

	return injectHeadMarkup(html, buildIslandsHeadMarkup(manifest, html));
};

type IslandPageContextStreamOptions = {
	hasIslands?: boolean;
	host?: IslandHost;
};

export const injectIslandPageContextStream = (
	stream: ReadableStream<string | Uint8Array>,
	options?: IslandPageContextStreamOptions
) => {
	const manifest = globalThis.__absoluteManifest;
	if (!manifest) return stream;
	const markup = buildIslandsHeadMarkup(manifest, undefined, options?.host);

	if (options?.hasIslands === true) {
		warnIfBootstrapMissing(manifest);

		return pipeStreamWithHeadInjection(stream, markup);
	}
	if (options?.hasIslands === false) {
		return stream;
	}

	return pipeStreamWithIslandMarkerDetection(stream, markup, () =>
		warnIfBootstrapMissing(manifest)
	);
};
/** `buildDir` is the absolute build directory: manifest entries inside it
 *  are server-side file paths and stay out of the page. */
export const setCurrentIslandManifest = (
	manifest: Record<string, string>,
	buildDir?: string
) => {
	globalThis.__absoluteManifest = manifest;
	Reflect.set(
		globalThis,
		MANIFEST_BUILD_DIR_KEY,
		buildDir?.replaceAll('\\', '/')
	);
};
