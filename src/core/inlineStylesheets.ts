import { readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { InlineStylesheetsConfig } from '../../types/build';
import { getBasePath } from '../utils/basePath';
import { readCspNonce } from '../utils/cspNonceRef';
import { rewriteHeadOfStream } from './routeHead';

/* `inlineStylesheets`: a small stylesheet the build produced goes into the
 * page as a `<style>`, instead of a `<link>` the browser must fetch before
 * it can paint.
 *
 * WHY. A page's stylesheet is render-blocking: on a first visit the
 * browser has the HTML and still cannot paint until a second request comes
 * back. For a stylesheet of a few kilobytes that round trip costs more than
 * the bytes. The price is that the CSS is sent again with every page
 * rather than cached once, which is why this is opt-in and limited by
 * size.
 *
 * WHERE. On the response, in the one place every kind of page passes
 * through (pageResponseCache.ts), so it works the same for React, Svelte,
 * Vue, Angular, HTML and HTMX pages, and a pre-rendered page is stored
 * with its styles already in. Only the head is looked at: a stylesheet
 * linked in the body is not render-blocking in the same way.
 *
 * WHICH LINKS. A `<link rel="stylesheet">` in the head whose `href` is a
 * file in the build directory no larger than `maxBytes`. Left alone: a
 * link to another origin; one with `integrity` (the check would be lost),
 * `disabled`, `precedence` (React manages those itself) or any `data-`
 * attribute (the framework's own island stylesheets, which a loader looks
 * for by that attribute); and a stylesheet containing `</style` or an
 * `@import`, which cannot be inlined as it is.
 *
 * HOW. The `<style>` goes where the link was, so the cascade order is
 * unchanged, and the link stays after it switched off (see `switchedOff`).
 * Relative `url()`s are rewritten against the stylesheet's own address,
 * since inside the page they would resolve against the page's.
 *
 * Production only: in development the HMR client swaps a stylesheet by
 * finding its `<link>`, so dev keeps the links. */

const SETTINGS = Symbol.for('absolutejs.inlineStylesheets');
const DEFAULT_MAX_BYTES = 16_384;
const LINK_RE = /<link\b[^>]*>/gi;
const STYLE_CLOSE_RE = /<\/style/i;
const IMPORT_RE = /@import\b/i;
const URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const ABSOLUTE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i;

type Settings = { buildDirectory: string; maxBytes: number };

/** Called by prepare(): the config's `inlineStylesheets`, for a production
 *  server, or undefined to leave pages as they are. */
export const setInlineStylesheets = (
	config: boolean | InlineStylesheetsConfig | undefined,
	buildDirectory: string
) => {
	if (!config) {
		Reflect.set(globalThis, SETTINGS, undefined);

		return;
	}
	const maxBytes =
		config === true
			? DEFAULT_MAX_BYTES
			: (config.maxBytes ?? DEFAULT_MAX_BYTES);
	const settings: Settings = {
		buildDirectory: resolve(buildDirectory),
		maxBytes
	};
	Reflect.set(globalThis, SETTINGS, settings);
	contents.clear();
};

const currentSettings = () => {
	const value: unknown = Reflect.get(globalThis, SETTINGS);
	if (typeof value !== 'object' || value === null) return undefined;
	const buildDirectory: unknown = Reflect.get(value, 'buildDirectory');
	const maxBytes: unknown = Reflect.get(value, 'maxBytes');
	if (typeof buildDirectory !== 'string' || typeof maxBytes !== 'number')
		return undefined;

	return { buildDirectory, maxBytes };
};

const attribute = (tag: string, name: string) => {
	const match = new RegExp(
		`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
		'i'
	).exec(tag);

	if (!match) return undefined;
	const [, doubleQuoted, singleQuoted, bare] = match;

	return doubleQuoted ?? singleQuoted ?? bare;
};

const hasAttribute = (tag: string, name: string) =>
	new RegExp(`\\s${name}(?:\\s*=|[\\s/>])`, 'i').test(tag);

/* Built files are hashed and never change while the server runs, so each
 * is read once; null records one that cannot be inlined. */
const contents = new Map<string, string | null>();

const rebasedUrls = (css: string, href: string) =>
	css.replace(URL_RE, (whole, quote: string, target: string) => {
		const trimmed = target.trim();
		if (ABSOLUTE_URL_RE.test(trimmed)) return whole;
		const url = new URL(trimmed, `http://stylesheet${href}`);

		return `url(${quote}${url.pathname}${url.search}${url.hash}${quote})`;
	});

const readStylesheet = (href: string, settings: Settings) => {
	const cached = contents.get(href);
	if (cached !== undefined) return cached;
	const record = (value: string | null) => {
		contents.set(href, value);

		return value;
	};
	const pathname = href.split(/[?#]/, 1)[0] ?? '';
	const basePath = getBasePath();
	const local =
		basePath && pathname.startsWith(`${basePath}/`)
			? pathname.slice(basePath.length)
			: pathname;
	let file: string;
	try {
		file = resolve(
			join(settings.buildDirectory, decodeURIComponent(local))
		);
	} catch {
		return record(null);
	}
	if (!file.startsWith(settings.buildDirectory + sep)) return record(null);
	try {
		if (statSync(file).size > settings.maxBytes) return record(null);
		const css = readFileSync(file, 'utf8');
		if (STYLE_CLOSE_RE.test(css) || IMPORT_RE.test(css))
			return record(null);

		return record(rebasedUrls(css, pathname));
	} catch {
		return record(null);
	}
};

const inlinable = (tag: string) => {
	const rel = attribute(tag, 'rel');
	if (!rel || !rel.toLowerCase().split(/\s+/).includes('stylesheet'))
		return undefined;
	if (
		hasAttribute(tag, 'integrity') ||
		hasAttribute(tag, 'disabled') ||
		hasAttribute(tag, 'precedence') ||
		/\sdata-[\w-]+/i.test(tag)
	)
		return undefined;
	const href = attribute(tag, 'href');
	if (!href || !href.startsWith('/') || href.startsWith('//'))
		return undefined;

	return href;
};

/* The link stays, switched off with a media query that never matches. A
 * page that hydrates its whole document (React) expects the element it
 * rendered at that spot, and a `<style>` in its place is a hydration error
 * that makes React re-render the page on the client. With the element kept
 * only an attribute differs, which React does not check in production and
 * Head's `suppressHydrationWarning` covers in development. The browser
 * still fetches the file, at low priority and without blocking the paint,
 * so it is cached for the next page. Svelte's head hydration matches nodes
 * by position, so it takes the `<style>` for its link and removes the
 * link; the rules still apply and nothing is fetched. */
const switchedOff = (tag: string) =>
	tag
		.replace(/\smedia\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '')
		.replace(/^<link/i, '<link media="not all"');

/** `head` (a document up to and including `</head>`) with each stylesheet
 *  link that qualifies preceded by a `<style>` holding it, and switched off. */
export const inlineStylesheetsInHead = (
	head: string,
	settings: Settings,
	nonce?: string
) =>
	head.replace(LINK_RE, (tag) => {
		const href = inlinable(tag);
		if (!href) return tag;
		const css = readStylesheet(href, settings);
		if (css === null) return tag;
		const media = attribute(tag, 'media');
		const mediaAttribute =
			media && media.toLowerCase() !== 'all'
				? ` media="${media.replaceAll('"', '&quot;')}"`
				: '';
		const nonceAttribute = nonce ? ` nonce="${nonce}"` : '';

		return `<style${nonceAttribute}${mediaAttribute}>${css}</style>${switchedOff(tag)}`;
	});

/** `response`, an HTML page, with its small stylesheets inlined, when the
 *  config asks for it. Unchanged otherwise. */
export const withInlinedStylesheets = (response: Response) => {
	const settings = currentSettings();
	if (!settings || !response.ok || !response.body) return response;
	const type = response.headers.get('content-type') ?? '';
	if (!type.includes('text/html')) return response;
	if (response.headers.has('content-encoding')) return response;
	const nonce = readCspNonce();
	const headers = new Headers(response.headers);
	headers.delete('content-length');

	return new Response(
		rewriteHeadOfStream(response.body, (head) =>
			inlineStylesheetsInHead(head, settings, nonce)
		),
		{ headers, status: response.status, statusText: response.statusText }
	);
};
