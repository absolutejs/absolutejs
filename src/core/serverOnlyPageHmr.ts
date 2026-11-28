import { nonceAttr } from '../utils/cspNonceRef';

/* Dev only. A page rendered with `client: 'none'` ships no client
 * JavaScript, so it would have no HMR connection either. Without bringing
 * a framework runtime back, it gets the same small inlined HMR client that
 * HTML and HTMX pages get (`injectHMRIntoHTMLFile` in core/build.ts), told
 * which framework rendered the page and that nothing on it hydrates: an
 * update to the page's code reloads it (dev/client/serverOnlyPage.ts),
 * while islands on it keep their own in-place updates.
 *
 * The bundle is built on the first such request and cached for the life
 * of the dev server; the tags are built per request, for that request's
 * CSP nonce. Production never calls this. */

export const SERVER_ONLY_PAGE_GLOBAL = '__ABSOLUTE_SERVER_ONLY_PAGE__';

let cachedBundle: Promise<string> | null = null;

const loadBundle = async () => {
	const { buildHMRClient } = await import('../dev/buildHMRClient');

	return buildHMRClient();
};

export const serverOnlyPageHmrShim = async (framework: string) => {
	cachedBundle ??= loadBundle();
	const bundle = await cachedBundle;
	const nonce = nonceAttr();

	return `<script${nonce}>window.__HMR_FRAMEWORK__=${JSON.stringify(framework)};window.${SERVER_ONLY_PAGE_GLOBAL}=true;</script><script${nonce} data-hmr-client>${bundle}</script>`;
};

const HEAD_OPEN = /<head(\s[^>]*)?>/i;

/** A finished document with the shim at the start of its `<head>`. */
export const withServerOnlyPageHmr = async (
	html: string,
	framework: string
) => {
	const shim = await serverOnlyPageHmrShim(framework);
	const match = HEAD_OPEN.exec(html);
	if (!match) return shim + html;
	const insertAt = match.index + match[0].length;

	return html.slice(0, insertAt) + shim + html.slice(insertAt);
};
