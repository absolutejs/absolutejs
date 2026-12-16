import { useEffect, useRef } from 'react';
import type { ScriptCallbacks, ScriptProps } from '../../../types/script';
import { SCRIPT_MARKER } from '../../client/scriptMarker';
import {
	loadLazyScript,
	observeScript,
	runScript,
	scriptInDocument
} from '../../client/scriptLoader';
import { readCspNonce } from '../../utils/cspNonceRef';
import { pageHydrates } from '../../utils/scriptHydrationRef';
import { scriptAttributes } from '../../utils/scriptAttributes';

/* JSX is not HTML: the shared helper produces DOM attribute names and
 * values (`crossorigin`, `defer=""`), which is what a head rendered as a
 * string and `setAttribute` both need, while React wants `crossOrigin`
 * and `defer={true}`.
 *
 * The props that map one-to-one are passed straight through from the
 * typed props, and the helper is still the single authority on the part
 * that could drift: WHETHER this strategy defers, runs async, or renders
 * nothing at all, and what the identity marker is. */
const dataAttributes = (attributes: Record<string, string | undefined>) =>
	Object.fromEntries(
		Object.entries(attributes).flatMap(([name, value]) =>
			name.startsWith('data-') && value !== undefined
				? [[name, value]]
				: []
		)
	);

/* A `<script>` React creates in the browser never runs: browsers don't
 * execute script elements made through innerHTML, which is how React makes
 * them, and React 19.3 says so in the console ("Encountered a script tag
 * while rendering React component"; Studio's tool library build,
 * 2026-12-14). A tag sent with the page runs, and hydration adopts it.
 *
 * So in the browser the component renders an inert placeholder: a
 * non-JavaScript type, no identity marker, and PENDING. Hydration adopts
 * the server's real tag regardless (a full-document render matches a
 * script by element, and suppressHydrationWarning keeps the server's
 * attributes), so a page load is unchanged and the real tag keeps its
 * marker. Only a tag React created itself carries PENDING, and the effect
 * then adds a tag that runs, once.
 *
 * `async` with a `src` is left alone: React hoists that into the head as a
 * resource and loads it itself. So is a script whose type already makes
 * it data (JSON-LD), which never runs anywhere. */
const PENDING = 'data-absolute-script-pending';
const INERT_TYPE = 'text/plain';
/* The types a browser runs: React's list, which decides when it warns. */
const EXECUTABLE_TYPES = new Set([
	'',
	'module',
	'application/ecmascript',
	'application/javascript',
	'application/x-ecmascript',
	'application/x-javascript',
	'text/ecmascript',
	'text/javascript',
	'text/javascript1.0',
	'text/javascript1.1',
	'text/javascript1.2',
	'text/javascript1.3',
	'text/javascript1.4',
	'text/javascript1.5',
	'text/jscript',
	'text/livescript',
	'text/x-ecmascript',
	'text/x-javascript'
]);
const executable = (type: string | undefined) =>
	type === undefined || EXECUTABLE_TYPES.has(type.trim().toLowerCase());

/* The two spellings React developers already write, and the ones a page
 * moved from `next/script` arrives with: inline source as children, and
 * configuration as plain `data-*` attributes (`data-domain="x"`). Without
 * these, `absolute migrate` could not rewrite that import, because a
 * hyphenated prop TypeScript does not check would vanish in silence and
 * take the tag's configuration with it. */
type DataAttributeProps = { [name: `data-${string}`]: string | undefined };
export type ReactScriptProps = ScriptProps &
	ScriptCallbacks &
	DataAttributeProps & {
		/** Inline source, the same as `code`. */
		children?: string;
	};

const DATA_PREFIX = 'data-';
const normalize = ({
	children,
	code,
	data,
	...rest
}: ReactScriptProps): ScriptProps => {
	const {
		async,
		crossOrigin,
		id,
		integrity,
		referrerPolicy,
		src,
		strategy,
		type
	} = rest;
	const merged: Record<string, string> = {
		...Object.fromEntries(
			Object.entries(rest).flatMap(([name, value]) =>
				name.startsWith(DATA_PREFIX) && typeof value === 'string'
					? [[name.slice(DATA_PREFIX.length), value]]
					: []
			)
		),
		...data
	};
	const inline =
		code ?? (typeof children === 'string' ? children : undefined);

	return {
		async,
		code: inline,
		crossOrigin,
		data: Object.keys(merged).length === 0 ? undefined : merged,
		id,
		integrity,
		referrerPolicy,
		src,
		strategy,
		type
	};
};

/**
 * A third-party script, with a loading strategy and an identity.
 *
 *   <Script src="https://plausible.io/js/script.js" data={{ domain: 'x' }} />
 *   <Script src="/consent.js" strategy="beforeInteractive" />
 *   <Script src="https://widget.example/chat.js" strategy="lazyOnload" />
 *
 * `afterInteractive` (the default) renders the tag with `defer`;
 * `beforeInteractive` renders it undeferred; `lazyOnload` renders nothing
 * and the client adds the tag once the window has loaded.
 *
 * The tag carries an identity — `id`, or `src` — and that is what makes it
 * run ONCE across a soft navigation. Without one, a page swap recreates
 * every script of the incoming page, so a tag two pages share runs again
 * on each: measured in a browser, an analytics counter read 1, then 2,
 * then 3 across two navigations.
 */
export const Script = (given: ReactScriptProps) => {
	const props = normalize(given);
	const { code, crossOrigin, integrity, referrerPolicy, src, type } = props;
	const lazy = props.strategy === 'lazyOnload';
	/* On the server, for a page that will hydrate, an `afterInteractive`
	 * script renders inert and runs once the page has hydrated, which is
	 * when Next.js runs it. As a live `defer` tag it ran first, and a
	 * third-party snippet that inserts its own script before the document's
	 * first one (Meta's pixel, Hotjar, the old Google Analytics tag) put that
	 * script inside React's tree: hydration claimed the foreign element,
	 * failed on the tag left over, rendered the page again and ran the
	 * script twice. A page that never hydrates keeps the live tag, having
	 * nothing to run it later. */
	const runsAfterHydration =
		typeof document !== 'undefined' ||
		(pageHydrates() &&
			(props.strategy ?? 'afterInteractive') === 'afterInteractive');
	const element = useRef<HTMLScriptElement>(null);
	/* The latest callbacks, called through these wrappers, so a parent that
	 * passes a new function each render is still told once. */
	const latest = useRef<ScriptCallbacks>(given);
	latest.current = given;
	const observed = useRef(false);
	useEffect(() => {
		const current = normalize(given);
		const { onError, onLoad, onReady } = latest.current;
		const wanted =
			!observed.current &&
			(onError !== undefined ||
				onLoad !== undefined ||
				onReady !== undefined);
		observed.current = true;
		const callbacks: ScriptCallbacks = wanted
			? {
					onError: (event) => latest.current.onError?.(event),
					onLoad: (event) => latest.current.onLoad?.(event),
					onReady: () => latest.current.onReady?.()
				}
			: {};
		if (lazy) loadLazyScript(current, callbacks);
		/* `given` rather than its fields: it is a new object every render,
		 * and `loadLazyScript` is a no-op once the tag is in the document,
		 * so an extra call costs a `querySelector`. */
		const placeholder = element.current;
		if (placeholder?.hasAttribute(PENDING)) {
			// Once per placeholder: an inline script with no identity would run on every render.
			placeholder.removeAttribute(PENDING);
			runScript(current, readCspNonce(), callbacks);

			return;
		}
		// The live tag the page was sent with (or React hoisted).
		if (!lazy && wanted) {
			const live = scriptInDocument(current) ?? placeholder;
			if (live) observeScript(live, callbacks);
		}
	}, [given, lazy]);
	const attributes = scriptAttributes(props);
	if (attributes === undefined) return null;
	const placeholder =
		runsAfterHydration &&
		executable(type) &&
		!(attributes.async !== undefined && src !== undefined);
	const rendered = dataAttributes(attributes);
	if (placeholder) delete rendered[SCRIPT_MARKER];

	return (
		<script
			{...rendered}
			{...(placeholder ? { [PENDING]: '' } : {})}
			ref={element}
			async={attributes.async !== undefined}
			crossOrigin={crossOrigin}
			defer={attributes.defer !== undefined}
			{...(code === undefined
				? {}
				: { dangerouslySetInnerHTML: { __html: code } })}
			integrity={integrity}
			nonce={readCspNonce()}
			referrerPolicy={referrerPolicy}
			src={src}
			suppressHydrationWarning
			type={placeholder ? INERT_TYPE : type}
		/>
	);
};
