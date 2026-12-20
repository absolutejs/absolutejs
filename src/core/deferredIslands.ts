import type {
	IslandFramework,
	RuntimeIslandRenderProps
} from '../../types/island';
import { signValue, verifyValue } from '../utils/signingSecret';
import { serializeIslandAttributes } from './islandMarkupAttributes';
import { deferredIslandKey } from './deferredIslandKey';
import { isPageCapture } from './prerenderCapture';
import { getCurrentAbsoluteRequest } from './requestContext';

/* Deferred islands (docs/DEFERRED_ISLANDS_PLAN.md).
 *
 * A deferred island is left out of the page's first response: the page
 * sends a fallback in its place, and the island's server render arrives
 * after. Two ways, picked by how the page is rendered:
 *
 * - A page rendered for this visitor streams it, in the same response,
 *   behind a Suspense boundary (React). No second request.
 * - A page rendered once for everybody (a pre-render, an ISR re-render,
 *   a partial-prerender shell, an HTML page the build wrote) cannot hold
 *   one visitor's island. It holds a signed token and a small script
 *   instead, which asks this server for the island while the page is
 *   still being parsed (`POST /__absolute/islands`, deferredIslandEndpoint.ts)
 *   and puts the answer in place. The islands runtime hydrates it from
 *   there like any island added to the page.
 *
 * The token is the island's component, framework, hydrate mode, persist
 * key and props, signed. The endpoint renders only what a token names, so
 * a visitor cannot ask it to render a component with props of their
 * choosing. The props are readable in the token, as they are in any
 * island's `data-props`. */

/* The placeholder is a `<div data-absolute-defer>`, whose value pairs the
 * server's element with the browser render's (React `useId`); one the
 * browser has to fill also carries `data-absolute-defer-token`. */
export const DEFERRED_ISLANDS_PATH = '/__absolute/islands';

const SIGN_PURPOSE = 'deferred-island';

const FRAMEWORKS: readonly IslandFramework[] = [
	'angular',
	'ember',
	'react',
	'svelte',
	'vue'
];

type TokenPayload = {
	component: string;
	framework: IslandFramework;
	hydrate?: RuntimeIslandRenderProps['hydrate'];
	persist?: string;
	props: Record<string, unknown>;
};

/** One line of the endpoint's answer (deferredIslandEndpoint.ts). */
type DeferredIslandAnswer = {
	data?: Record<string, unknown>;
	error?: boolean;
	html?: string;
	i: number[];
	stale?: boolean;
	style?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isFramework = (value: unknown): value is IslandFramework =>
	FRAMEWORKS.some((framework) => framework === value);

const isHydrate = (
	value: unknown
): value is RuntimeIslandRenderProps['hydrate'] =>
	value === undefined ||
	typeof value === 'string' ||
	(isRecord(value) && typeof value.media === 'string');

const toIsland = (payload: unknown): RuntimeIslandRenderProps | undefined => {
	if (!isRecord(payload)) return undefined;
	const { component, framework, hydrate, persist, props } = payload;
	if (
		typeof component !== 'string' ||
		!isFramework(framework) ||
		!isRecord(props)
	)
		return undefined;
	if (
		!isHydrate(hydrate) ||
		(persist !== undefined && typeof persist !== 'string')
	)
		return undefined;

	return {
		component,
		framework,
		...(hydrate === undefined ? {} : { hydrate }),
		...(persist === undefined ? {} : { persist }),
		props
	};
};

/** `defer` on an `<absolute-island>` element: bare, or `defer="…"`. */
export const DEFERRED_ISLAND_TAG_ATTRIBUTE = /(?:^|\s)defer(?=[\s=/]|$)/i;

/** The inline script that ends a placeholder. */
export const deferredIslandLoaderScript = () =>
	`(${loadDeferredIslands.toString()})(document.currentScript);`;

/** What ends that placeholder, after its fallback: the loader and the
 *  closing tag. */
export const deferredIslandPlaceholderEnd = (nonce?: string) =>
	`<script${nonce ? ` nonce="${nonce}"` : ''}>${deferredIslandLoaderScript()}</script></div>`;

/** A placeholder the browser fills, as HTML, around `fallbackHtml`. HTML
 *  pages get the request's nonce on every inline script
 *  (staticHtmlNonce.ts), so they pass none; Angular pages pass theirs. */
export const deferredIslandPlaceholderHtml = (
	island: RuntimeIslandRenderProps,
	fallbackHtml: string,
	nonce?: string
) =>
	deferredIslandPlaceholderStart(island) +
	fallbackHtml +
	deferredIslandPlaceholderEnd(nonce);

/** The opening tag of a placeholder the browser fills. */
export const deferredIslandPlaceholderStart = (
	island: RuntimeIslandRenderProps
) =>
	`<div ${serializeIslandAttributes({
		'data-absolute-defer': '',
		'data-absolute-defer-token': signDeferredIsland(island),
		'data-component': island.component,
		'data-framework': island.framework
	})}>`;

/** Whether the page being rendered is a copy for everybody, where a
 *  deferred island has to be fetched by the browser: the pre-render
 *  process, the server's own re-capture of a page (an ISR re-render,
 *  `revalidatePath`, a partial-prerender shell), or a render with no
 *  request at all (the build). Any other render is one visitor's, and
 *  streams the island. */
export const isDeferredIslandCapture = (
	request: Request | undefined = getCurrentAbsoluteRequest()
) => request === undefined || isPageCapture(request);

/* The browser half. Runs from an inline script at the end of each
 * placeholder, so it must use nothing from outside its own body (it is
 * inlined with `.toString()`).
 *
 * The first placeholder's script starts a batch and the request goes out
 * on the next task, with every placeholder parsed by then; one that comes
 * later starts the next batch. The answer is one JSON line per island, in
 * the order they finish rendering, each put in place as it arrives:
 *
 * - `html`: the island's markup, which replaces the fallback; `style`,
 *   its stylesheet, linked first when the page has not; and `data`, a Vue
 *   island's `useServerData` results, merged into the global the hook
 *   reads first, so the island hydrates with them instead of fetching.
 * - `stale`: the server did not sign this token (a deploy changed the
 *   key). The page reloads once to get fresh tokens; a second stale
 *   answer within the session leaves the fallbacks.
 * - `error`: the island failed to render; the fallback stays. */
export const loadDeferredIslands = (script: HTMLScriptElement | null) => {
	const wrapper = script?.parentElement;
	script?.remove();
	if (!wrapper) return;
	const scope: { __absoluteDeferred?: Element[] } & typeof globalThis =
		globalThis;
	const pending = scope.__absoluteDeferred;
	if (pending) {
		pending.push(wrapper);

		return;
	}
	const batch = [wrapper];
	scope.__absoluteDeferred = batch;
	const guard = `absolute:deferred-reload:${location.pathname}`;
	const storage = () => {
		try {
			return sessionStorage;
		} catch {
			return null;
		}
	};
	const place = (line: string) => {
		if (line.trim() === '') return;
		const answer: DeferredIslandAnswer = JSON.parse(line);
		const { data, html, style } = answer;
		if (data) {
			const holder: {
				__ABSOLUTE_SERVER_DATA__?: object;
			} & typeof globalThis = globalThis;
			holder.__ABSOLUTE_SERVER_DATA__ = Object.assign(
				holder.__ABSOLUTE_SERVER_DATA__ ?? {},
				data
			);
		}
		if (
			typeof style === 'string' &&
			!document.querySelector(`link[href="${style}"]`)
		) {
			const link = document.createElement('link');
			link.rel = 'stylesheet';
			link.href = style;
			link.nonce =
				document.querySelector<HTMLScriptElement>('script[nonce]')
					?.nonce ?? '';
			document.head.append(link);
		}
		if (typeof html === 'string') {
			answer.i.forEach((index) => {
				const target = batch[index];
				if (!target) return;
				target.removeAttribute('data-absolute-defer-token');
				target.innerHTML = html;
			});
			storage()?.removeItem(guard);

			return;
		}
		if (!answer.stale) return;
		const store = storage();
		if (!store || store.getItem(guard)) return;
		store.setItem(guard, '1');
		location.reload();
	};
	const read = async (response: Response) => {
		if (!response.ok || !response.body) return;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffered = '';
		for (;;) {
			// eslint-disable-next-line no-await-in-loop
			const { done, value } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			const lines = buffered.split('\n');
			buffered = lines.pop() ?? '';
			lines.forEach(place);
		}
		place(buffered);
	};
	setTimeout(() => {
		scope.__absoluteDeferred = undefined;
		const tokens = batch.map(
			(element) => element.getAttribute('data-absolute-defer-token') ?? ''
		);
		fetch('/__absolute/islands', {
			body: JSON.stringify({ tokens }),
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json' },
			method: 'POST'
		})
			.then(read)
			.catch(() => undefined);
	}, 0);
};

/** A token naming `island`, signed with this deployment's key. */
export const signDeferredIsland = (island: RuntimeIslandRenderProps) => {
	const payload: TokenPayload = {
		component: island.component,
		framework: island.framework,
		...(island.hydrate === undefined ? {} : { hydrate: island.hydrate }),
		...(typeof island.persist === 'string' && island.persist !== ''
			? { persist: island.persist }
			: {}),
		props: island.props
	};
	const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');

	return `${encoded}.${signValue(SIGN_PURPOSE, encoded, deferredIslandKey())}`;
};

/** The island a token names, or undefined when this server did not sign
 *  it: tampered with, or signed with another key (a page from before a
 *  key change), which the browser reads as a page gone stale. */
export const verifyDeferredIsland = (token: string) => {
	const separator = token.lastIndexOf('.');
	if (separator <= 0 || separator === token.length - 1) return undefined;
	const encoded = token.slice(0, separator);
	const signature = token.slice(separator + 1);
	if (!verifyValue(SIGN_PURPOSE, encoded, signature, deferredIslandKey()))
		return undefined;
	try {
		return toIsland(
			JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'))
		);
	} catch {
		return undefined;
	}
};
