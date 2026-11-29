import { nonceAttr } from '../utils/cspNonceRef';
import { isDevelopmentRuntime } from '../utils/runtimeMode';

/* A page rendered with `client: 'none'` ships no client JavaScript, so it
 * would have no HMR connection either. Without bringing a framework
 * runtime back, in dev it gets the same small inlined HMR client that HTML
 * and HTMX pages get (`injectHMRIntoHTMLFile` in core/build.ts), told
 * which framework rendered the page and that nothing on it hydrates: an
 * update to the page's code reloads it (dev/client/serverOnlyPage.ts),
 * while islands on it keep their own in-place updates.
 *
 * The bundle is built on the first such request and cached for the life
 * of the dev server; the tags are built per request, for that request's
 * CSP nonce. Production gets only the marker. */

export const SERVER_ONLY_PAGE_GLOBAL = '__ABSOLUTE_SERVER_ONLY_PAGE__';

/** Marks a page rendered with `client: 'none'`, in every mode: the islands
 *  bootstrap enhances such a page's `<form data-absolute-action>` forms,
 *  since the page has no script of its own to do it
 *  (build/islandBootstrap.ts). Pages that hydrate are not marked: what
 *  their forms do is up to the page. */
export const SERVER_ONLY_PAGE_MARKER =
	'<meta name="absolute-page" content="server-only">';

const HEAD_OPEN = /<head(\s[^>]*)?>/i;

let cachedBundle: Promise<string> | null = null;

const loadBundle = async () => {
	const { buildHMRClient } = await import('../dev/buildHMRClient');

	return buildHMRClient();
};

/** `html` with `tags` at the start of its `<head>`. */
export const insertIntoHead = (html: string, tags: string) => {
	const match = HEAD_OPEN.exec(html);
	if (!match) return tags + html;
	const insertAt = match.index + match[0].length;

	return html.slice(0, insertAt) + tags + html.slice(insertAt);
};

/** What goes at the start of a `client: 'none'` page's `<head>`: the
 *  marker, and in dev the HMR shim. */
export const serverOnlyPageHead = async (framework: string) =>
	SERVER_ONLY_PAGE_MARKER +
	(isDevelopmentRuntime() ? await serverOnlyPageHmrShim(framework) : '');

/** The dev HMR client's tags for a `client: 'none'` page. */
export const serverOnlyPageHmrShim = async (framework: string) => {
	cachedBundle ??= loadBundle();
	const bundle = await cachedBundle;
	const nonce = nonceAttr();

	return `<script${nonce}>window.__HMR_FRAMEWORK__=${JSON.stringify(framework)};window.${SERVER_ONLY_PAGE_GLOBAL}=true;</script><script${nonce} data-hmr-client>${bundle}</script>`;
};

/** A finished `client: 'none'` document with its head tags. */
export const withServerOnlyPageHead = async (html: string, framework: string) =>
	insertIntoHead(html, await serverOnlyPageHead(framework));
