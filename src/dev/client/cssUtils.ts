import { withClientBasePath, withoutClientBasePath } from './basePath';
/* CSS reload/preload utilities for HMR */

import type {
	CSSUpdateResult,
	StylesheetReloadFailure
} from '../../../types/client';
import {
	CSS_ERROR_RESOLVE_DELAY_MS,
	CSS_MAX_CHECK_ATTEMPTS,
	CSS_MAX_PARSE_TIMEOUT_MS,
	CSS_RELOAD_BACKOFF_BASE_MS,
	CSS_RELOAD_BACKOFF_MAX_MS,
	CSS_SHEET_READY_TIMEOUT_MS,
	DOM_UPDATE_DELAY_MS,
	HTTP_STATUS_GONE,
	HTTP_STATUS_NOT_FOUND,
	RAF_BATCH_COUNT
} from './constants';
import { hmrState } from './hmrState';

export const getCSSBaseName = (href: string) => {
	const fileName = href.split('?')[0]?.split('/').pop() || '';

	return fileName.split('.')[0] ?? '';
};

const baseNamesMatch = (baseA: string, baseB: string) =>
	baseA === baseB || baseA.includes(baseB) || baseB.includes(baseA);

const findMatchingLink = (baseNew: string) => {
	const links = document.head.querySelectorAll('link[rel="stylesheet"]');
	for (const existing of links) {
		if (!(existing instanceof HTMLLinkElement)) continue;
		const existingHref = existing.getAttribute('href') || '';
		const baseExisting = getCSSBaseName(existingHref);
		if (baseNamesMatch(baseExisting, baseNew)) {
			return existing;
		}
	}

	return null;
};

const createTimestampedLink = (href: string) => {
	const newLinkElement = document.createElement('link');
	newLinkElement.rel = 'stylesheet';
	newLinkElement.media = 'print';
	const newHref = `${href + (href.includes('?') ? '&' : '?')}t=${Date.now()}`;
	newLinkElement.href = newHref;

	return { newHref, newLinkElement };
};

const processNewLink = (
	newLink: Element,
	linksToRemove: HTMLLinkElement[],
	linksToActivate: HTMLLinkElement[],
	linksToWaitFor: Promise<void>[]
) => {
	const href = newLink.getAttribute('href');
	if (!href) return;

	const baseNew = getCSSBaseName(href);
	const existingLink = findMatchingLink(baseNew);

	if (!existingLink) {
		const { newHref, newLinkElement } = createTimestampedLink(href);
		linksToActivate.push(newLinkElement);
		const loadPromise = createCSSLoadPromise(newLinkElement, newHref);
		document.head.appendChild(newLinkElement);
		linksToWaitFor.push(loadPromise);

		return;
	}

	const existingHrefAttr = existingLink.getAttribute('href');
	const existingHref = existingHrefAttr ? existingHrefAttr.split('?')[0] : '';
	const [newHrefBase] = href.split('?');
	if (existingHref === newHrefBase) return;

	const { newHref, newLinkElement } = createTimestampedLink(href);
	linksToRemove.push(existingLink);
	linksToActivate.push(newLinkElement);
	const loadPromise = createCSSLoadPromise(newLinkElement, newHref);
	document.head.appendChild(newLinkElement);
	linksToWaitFor.push(loadPromise);
};

export const processCSSLinks = (headHTML: string) => {
	const tempDiv = document.createElement('div');
	tempDiv.innerHTML = headHTML;
	const newStylesheets = tempDiv.querySelectorAll('link[rel="stylesheet"]');
	const existingStylesheets = Array.from(
		document.head.querySelectorAll<HTMLLinkElement>(
			'link[rel="stylesheet"]'
		)
	);

	const newHrefs = Array.from(newStylesheets).map((link) => {
		const href = link.getAttribute('href') || '';

		return getCSSBaseName(href);
	});

	const linksToRemove: HTMLLinkElement[] = [];
	const linksToWaitFor: Promise<void>[] = [];
	const linksToActivate: HTMLLinkElement[] = [];

	newStylesheets.forEach((newLink) => {
		processNewLink(newLink, linksToRemove, linksToActivate, linksToWaitFor);
	});

	existingStylesheets.forEach((existingLink) => {
		const existingHref = existingLink.getAttribute('href') || '';
		const baseExisting = getCSSBaseName(existingHref);
		const stillExists = newHrefs.some((newBase) =>
			baseNamesMatch(baseExisting, newBase)
		);
		if (stillExists) return;

		const wasHandled = Array.from(newStylesheets).some((newLink) => {
			const newHref = newLink.getAttribute('href') || '';
			const baseNewLocal = getCSSBaseName(newHref);

			return baseNamesMatch(baseExisting, baseNewLocal);
		});

		if (!wasHandled) {
			linksToRemove.push(existingLink);
		}
	});

	return { linksToActivate, linksToRemove, linksToWaitFor };
};

const findManifestHref = (
	manifest: Record<string, string>,
	baseName: string
) => {
	const manifestKey = `${baseName
		.split('-')
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('')}CSS`;

	if (manifest[manifestKey]) {
		return manifest[manifestKey];
	}

	for (const [key, value] of Object.entries(manifest)) {
		if (key.endsWith('CSS') && value.includes(baseName)) {
			return value;
		}
	}

	return null;
};

/** Move the loaded stylesheet back onto the original `<link>` and drop the
 *  clone. The original stays in the document: a framework that rendered it
 *  (React hoists page `<link>`s into `<head>`) still owns that node and
 *  removes it itself on its next unmount, which fails if it is gone. The new
 *  href is already cached, so the original re-applies it without a flash. */
const adoptHref = (
	original: HTMLLinkElement,
	replacement: HTMLLinkElement,
	href: string
) => {
	const dropReplacement = () => replacement.remove();
	original.addEventListener('load', dropReplacement, { once: true });
	original.addEventListener('error', dropReplacement, { once: true });
	original.href = href;
	setTimeout(dropReplacement, CSS_MAX_PARSE_TIMEOUT_MS);
};

/* A stylesheet whose replacement fails is either gone (its source was
   deleted, so the server answers 404) or briefly unreachable (a rate limit,
   a dropped connection). Neither may be refetched on every update: each
   `style-update` reloads every stylesheet on the page, so an agent writing
   files turned one deleted stylesheet into thousands of requests.
   A gone stylesheet is disabled and only tried again once the manifest
   points it at a different file; an unreachable one backs off. */
const MISSING_STYLESHEET_ATTRIBUTE = 'data-absolute-hmr-missing';
const reloadFailures = new WeakMap<HTMLLinkElement, StylesheetReloadFailure>();

const hrefPath = (href: string) => new URL(href, window.location.href).pathname;

const isStylesheetGone = (href: string) =>
	fetch(href, { cache: 'no-store' }).then(
		(response) =>
			response.status === HTTP_STATUS_NOT_FOUND ||
			response.status === HTTP_STATUS_GONE,
		() => false
	);

const markStylesheetGone = (link: HTMLLinkElement, href: string) => {
	reloadFailures.delete(link);
	// Disable rather than remove: a framework that rendered the `<link>`
	// (React hoists page links into `<head>`) still owns the node.
	link.disabled = true;
	link.setAttribute(MISSING_STYLESHEET_ATTRIBUTE, hrefPath(href));
};

const recordReloadFailure = (link: HTMLLinkElement, href: string) => {
	const path = hrefPath(href);
	const previous = reloadFailures.get(link);
	const count = previous?.path === path ? previous.count + 1 : 1;
	const delay = Math.min(
		CSS_RELOAD_BACKOFF_BASE_MS * 2 ** (count - 1),
		CSS_RELOAD_BACKOFF_MAX_MS
	);
	reloadFailures.set(link, { count, path, retryAt: Date.now() + delay });
};

const clearReloadFailure = (link: HTMLLinkElement) => {
	reloadFailures.delete(link);
	if (!link.hasAttribute(MISSING_STYLESHEET_ATTRIBUTE)) return;
	link.removeAttribute(MISSING_STYLESHEET_ATTRIBUTE);
	link.disabled = false;
};

/* Whether a reload of `link` to `href` should be skipped: the stylesheet is
   known to be gone and the manifest still names the same file, or it failed
   recently and is backing off. */
const shouldSkipReload = (link: HTMLLinkElement, href: string) => {
	const path = hrefPath(href);
	if (link.getAttribute(MISSING_STYLESHEET_ATTRIBUTE) === path) return true;
	const failure = reloadFailures.get(link);

	return failure?.path === path && Date.now() < failure.retryAt;
};

const replaceStylesheetLink = (
	existingLink: HTMLLinkElement,
	newHref: string,
	attempt = 0
) => {
	const replacement = existingLink.cloneNode(true);
	if (!(replacement instanceof HTMLLinkElement)) {
		return Promise.resolve(false);
	}
	replacement.disabled = false;
	replacement.removeAttribute(MISSING_STYLESHEET_ATTRIBUTE);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	let settled = false;
	const finish = (applied: boolean) => {
		if (settled) return;
		settled = true;
		if (applied) {
			clearReloadFailure(existingLink);
			adoptHref(existingLink, replacement, newHref);
		} else {
			replacement.remove();
			recordReloadFailure(existingLink, newHref);
		}
		resolve(applied);
	};
	// The `<link>` error does not say why it failed. Ask once: a 404/410
	// means the stylesheet was deleted, anything else is worth one retry.
	const recoverFromError = async () => {
		if (await isStylesheetGone(newHref)) {
			markStylesheetGone(existingLink, newHref);
			resolve(false);

			return;
		}
		const retryHref = `${newHref}${newHref.includes('?') ? '&' : '?'}retry=${Date.now()}`;
		resolve(
			await replaceStylesheetLink(existingLink, retryHref, attempt + 1)
		);
	};
	replacement.onload = () => finish(true);
	replacement.onerror = () => {
		if (settled) return;
		if (attempt >= 1) {
			finish(false);

			return;
		}
		settled = true;
		replacement.remove();
		void recoverFromError();
	};
	replacement.href = newHref;
	existingLink.after(replacement);
	setTimeout(() => {
		if (replacement.sheet) finish(true);
	}, CSS_SHEET_READY_TIMEOUT_MS);
	setTimeout(
		() => finish(Boolean(replacement.sheet)),
		CSS_MAX_PARSE_TIMEOUT_MS
	);

	return promise;
};

const updateStylesheetLink = (
	link: Element,
	manifest: Record<string, string>
) => {
	if (!(link instanceof HTMLLinkElement)) return Promise.resolve(true);
	const href = link.getAttribute('href');
	if (!href || href.includes('htmx.min.js')) return Promise.resolve(true);

	let newHref: string | null = null;
	if (manifest) {
		const baseName = getCSSBaseName(href);
		const found = findManifestHref(manifest, baseName);
		// The manifest is root-absolute; the page is served under its base.
		newHref = found ? withClientBasePath(found) : null;
	}
	const currentUrl = new URL(href, window.location.href);
	if (!newHref && currentUrl.origin !== window.location.origin) {
		return Promise.resolve(true);
	}

	let replacementHref: string;
	if (newHref && newHref !== href) {
		replacementHref = `${newHref}?t=${Date.now()}`;
	} else {
		currentUrl.searchParams.set('t', Date.now().toString());
		replacementHref = currentUrl.toString();
	}
	if (shouldSkipReload(link, replacementHref)) {
		return Promise.resolve(link.hasAttribute(MISSING_STYLESHEET_ATTRIBUTE));
	}

	return replaceStylesheetLink(link, replacementHref);
};

/** Static asset edits must invalidate mounted image and favicon URLs too. */
export const refreshStaticAsset = (assetUrl: string) => {
	const changed = new URL(withClientBasePath(assetUrl), window.location.href);
	if (changed.origin !== window.location.origin) return;
	for (const element of document.querySelectorAll<
		HTMLImageElement | HTMLLinkElement
	>('img[src], link[rel~="icon"][href]')) {
		const attribute = element instanceof HTMLImageElement ? 'src' : 'href';
		const current = new URL(
			element.getAttribute(attribute) ?? '',
			window.location.href
		);
		if (
			current.origin !== changed.origin ||
			current.pathname !== changed.pathname
		)
			continue;
		current.searchParams.set(
			'hmr',
			`${Date.now()}-${++styleReloadSequence}`
		);
		element.setAttribute(attribute, current.href);
	}
};

/* A stylesheet a JS module imported, whose file has since been deleted: its
   rules are gone from the project, so they go from the page too, and the
   update that found it gone applied. Anything else (a syntax error the
   server answers with a 500) stays a failure, and the `<style>` keeps its
   last good rules. */
const dropDeletedImportedStylesheet = async (
	style: HTMLStyleElement,
	href: string
) => {
	if (!(await isStylesheetGone(href))) return false;
	style.remove();

	return true;
};

/** Refresh CSS imported by JS as well as linked bundles. Update the original
 * style nodes in place so overrides keep their cascade order. */
export const reloadImportedStylesheets = async (
	load: (url: string) => Promise<unknown> = (url) => import(url)
) => {
	const styles = Array.from(
		document.querySelectorAll<HTMLStyleElement>('style[data-hmr-src]')
	);
	const results = await Promise.all(
		styles.map(async (style) => {
			try {
				const source = style.dataset.hmrSrc;
				if (!source) return false;
				const url = new URL(source, window.location.href);
				if (
					url.origin !== window.location.origin ||
					!withoutClientBasePath(url.pathname).startsWith('/@src/')
				)
					return false;
				url.searchParams.set(
					'hmr',
					`${Date.now()}-${++styleReloadSequence}`
				);

				return await load(url.href).then(
					() => true,
					() => dropDeletedImportedStylesheet(style, url.href)
				);
			} catch {
				return false;
			}
		})
	);

	return results.every(Boolean);
};

let styleReloadSequence = 0;

export const reloadCSSStylesheets = (manifest: Record<string, string>) => {
	const stylesheets = Array.from(
		document.querySelectorAll('link[rel="stylesheet"]')
	);

	return Promise.all([
		...stylesheets.map((link) => updateStylesheetLink(link, manifest)),
		reloadImportedStylesheets()
	]).then((results) => results.every(Boolean));
};

export const swapCSSStylesheet = (
	cssUrl: string,
	matches: (href: string) => boolean
) => {
	const existingLink = Array.from(
		document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
	).find((link) => matches(link.getAttribute('href') ?? ''));
	if (!existingLink) return Promise.resolve(false);

	return replaceStylesheetLink(
		existingLink,
		`${cssUrl}${cssUrl.includes('?') ? '&' : '?'}t=${Date.now()}`
	);
};

const createCSSLoadPromise = (
	linkElement: HTMLLinkElement,
	newHref: string
) => {
	const { promise, resolve } = Promise.withResolvers<void>();
	let resolved = false;
	const doResolve = function () {
		if (resolved) return;
		resolved = true;
		resolve();
	};

	const verifyCSSOM = function () {
		try {
			const sheets = Array.from(document.styleSheets);

			return sheets.some(
				(sheet) =>
					sheet.href &&
					sheet.href.includes(newHref.split('?')[0] ?? '')
			);
		} catch {
			return false;
		}
	};

	linkElement.onload = function () {
		let checkCount = 0;
		const checkCSSOM = function () {
			checkCount++;
			if (verifyCSSOM() || checkCount > CSS_MAX_CHECK_ATTEMPTS) {
				doResolve();
			} else {
				requestAnimationFrame(checkCSSOM);
			}
		};
		requestAnimationFrame(checkCSSOM);
	};

	linkElement.onerror = function () {
		setTimeout(() => {
			doResolve();
		}, CSS_ERROR_RESOLVE_DELAY_MS);
	};

	setTimeout(() => {
		if (linkElement.sheet && !resolved) {
			doResolve();
		}
	}, CSS_SHEET_READY_TIMEOUT_MS);

	setTimeout(() => {
		if (!resolved) {
			doResolve();
		}
	}, CSS_MAX_PARSE_TIMEOUT_MS);

	return promise;
};

const removeLinks = (linksToRemove: HTMLLinkElement[]) => {
	linksToRemove.forEach((link) => {
		if (link.parentNode) {
			link.remove();
		}
	});
};

const activateLinks = (linksToActivate: HTMLLinkElement[]) => {
	linksToActivate.forEach((link) => {
		link.media = 'all';
	});
};

const chainRAF = (depth: number, callback: () => void) => {
	if (depth <= 0) {
		callback();

		return;
	}
	requestAnimationFrame(() => {
		chainRAF(depth - 1, callback);
	});
};

/* Coordinate CSS load with body update: waits for CSS, patches body,
   activates new CSS, removes old CSS. Handles first-update delay. */
export const waitForCSSAndUpdate = (
	cssResult: CSSUpdateResult,
	updateBody: () => void | Promise<void>
) => {
	const { linksToActivate, linksToRemove, linksToWaitFor } = cssResult;
	const { promise, reject, resolve } = Promise.withResolvers<void>();
	const doUpdate = () => {
		chainRAF(RAF_BATCH_COUNT, () => {
			let updateResult: void | Promise<void>;
			try {
				updateResult = updateBody();
				activateLinks(linksToActivate);
			} catch (error) {
				reject(error);

				return;
			}
			void Promise.resolve(updateResult).then(
				() => {
					requestAnimationFrame(() => {
						removeLinks(linksToRemove);
						hmrState.isFirstHMRUpdate = false;
						resolve();
					});
				},
				(error: unknown) => reject(error)
			);
		});
	};
	const scheduleUpdate = () => {
		if (hmrState.isFirstHMRUpdate || linksToWaitFor.length > 0) {
			setTimeout(doUpdate, DOM_UPDATE_DELAY_MS);
		} else {
			doUpdate();
		}
	};
	if (linksToWaitFor.length > 0) {
		void Promise.all(linksToWaitFor).then(scheduleUpdate, reject);
	} else {
		scheduleUpdate();
	}

	return promise;
};
