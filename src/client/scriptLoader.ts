/* `strategy="lazyOnload"`: the tag is not in the page at all, and the
 * client adds it once the window has loaded and the main thread is idle.
 *
 * The DOM is the registry. A tag that has run carries its identity marker
 * and stays in the document — on a soft navigation the navigation layer
 * carries that element over rather than recreating it — so "has this
 * already loaded?" is a query against the live document rather than a set
 * kept on `globalThis`. There is nothing to seed, nothing to invalidate,
 * and nothing that can disagree with what the page actually contains.
 *
 * That matters more here than it looks. A soft navigation re-runs the
 * incoming page's module entries under a fresh URL, so module scope is
 * NOT shared across a visit (see client/islandHydrationState.ts, where
 * exactly that assumption made an island mount once per visit squared).
 * A module-level `Set` of loaded scripts would have been empty on arrival
 * and every lazy script would have been added again. */

import type { ScriptCallbacks, ScriptProps } from '../../types/script';
import {
	insertedScriptAttributes,
	scriptIdentity
} from '../utils/scriptAttributes';
import { SCRIPT_MARKER } from './scriptMarker';

const IDLE_TIMEOUT_MS = 2000;

const inDocument = (identity: string | undefined) => {
	if (identity === undefined) return null;
	const selector = `script[${SCRIPT_MARKER}="${CSS.escape(identity)}"]`;

	return document.querySelector<HTMLScriptElement>(selector);
};

/* Whether a script has loaded, kept on the element, since the element is
 * the registry (see above): `loaded`, `error`, or absent while pending. */
const STATE = 'data-absolute-script-state';
const ERROR_STATUS = 400;

/* A tag the page was sent with carries no state: nothing was listening
 * when it ran. An inline one ran as it was parsed; one with a `src` has
 * finished if the browser timed its fetch to the end, and failed if that
 * fetch was answered with an error status. Undefined while pending. */
const settledState = (element: HTMLScriptElement) => {
	const state = element.getAttribute(STATE);
	if (state === 'loaded' || state === 'error') return state;
	if (!element.src) return 'loaded';
	const entry = performance
		.getEntriesByName(element.src, 'resource')
		.find(
			(candidate): candidate is PerformanceResourceTiming =>
				candidate instanceof PerformanceResourceTiming
		);
	if (entry === undefined || entry.responseEnd === 0) return undefined;
	const status: unknown = Reflect.get(entry, 'responseStatus');

	return typeof status === 'number' && status >= ERROR_STATUS
		? 'error'
		: 'loaded';
};

const track = (element: HTMLScriptElement) => {
	if (element.hasAttribute(STATE)) return;
	element.addEventListener(
		'load',
		() => element.setAttribute(STATE, 'loaded'),
		{ once: true }
	);
	element.addEventListener(
		'error',
		() => element.setAttribute(STATE, 'error'),
		{
			once: true
		}
	);
};

/** Tells `callbacks` about the script `element` is: `onReady` at once if it
 *  has loaded already, otherwise `onLoad` then `onReady` when it does, or
 *  `onError`. */
export const observeScript = (
	element: HTMLScriptElement,
	callbacks: ScriptCallbacks
) => {
	const settled = settledState(element);
	if (settled === 'error') {
		callbacks.onError?.(new Event('error'));

		return;
	}
	if (settled === 'loaded') {
		callbacks.onReady?.();

		return;
	}
	track(element);
	element.addEventListener(
		'load',
		(event) => {
			callbacks.onLoad?.(event);
			callbacks.onReady?.();
		},
		{ once: true }
	);
	element.addEventListener('error', (event) => callbacks.onError?.(event), {
		once: true
	});
};

/** The script for `props` in the document, once it is there. */
export const scriptInDocument = (props: ScriptProps) =>
	inDocument(scriptIdentity(props));

const whenIdle = (run: () => void) => {
	const idle: unknown = Reflect.get(window, 'requestIdleCallback');
	if (typeof idle === 'function') {
		Reflect.apply(idle, window, [run, { timeout: IDLE_TIMEOUT_MS }]);

		return;
	}
	window.setTimeout(run, 0);
};

const insert = (
	props: ScriptProps,
	nonce?: string,
	callbacks: ScriptCallbacks = {}
) => {
	const existing = inDocument(scriptIdentity(props));
	if (existing) {
		observeScript(existing, callbacks);

		return;
	}
	const element = document.createElement('script');
	const attributes = insertedScriptAttributes(props);
	for (const [name, value] of Object.entries(attributes ?? {}))
		element.setAttribute(name, value);
	if (nonce !== undefined) element.nonce = nonce;
	if (props.code !== undefined) element.text = props.code;
	if (props.src === undefined) {
		// Inline: it runs as it is appended, and fires no load event.
		document.head.append(element);
		element.setAttribute(STATE, 'loaded');
		callbacks.onReady?.();

		return;
	}
	observeScript(element, callbacks);
	document.head.append(element);
};

/** Runs the script now, unless a tag with its identity is already in the
 *  document. For a `<Script>` first rendered in the browser (a client
 *  navigation, or a tree React re-created): a `<script>` React creates
 *  never runs, so the component renders an inert placeholder and this adds
 *  the tag that does. */
export const loadLazyScript = (
	props: ScriptProps,
	callbacks: ScriptCallbacks = {}
) => {
	if (typeof document === 'undefined') return;
	const existing = inDocument(scriptIdentity(props));
	if (existing) {
		observeScript(existing, callbacks);

		return;
	}
	if (document.readyState === 'complete') {
		whenIdle(() => insert(props, undefined, callbacks));

		return;
	}
	window.addEventListener(
		'load',
		() => whenIdle(() => insert(props, undefined, callbacks)),
		{ once: true }
	);
};
export const mountScript = (
	props: ScriptProps,
	callbacks: ScriptCallbacks,
	nonce?: string
) => {
	if (typeof document === 'undefined') return;
	if (props.strategy === 'lazyOnload') {
		loadLazyScript(props, callbacks);

		return;
	}
	runScript(props, nonce, callbacks);
};
export const runScript = (
	props: ScriptProps,
	nonce?: string,
	callbacks: ScriptCallbacks = {}
) => {
	if (typeof document === 'undefined') return;
	insert(props, nonce, callbacks);
};
