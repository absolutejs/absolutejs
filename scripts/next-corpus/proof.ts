/* What the corpus run measures in a browser, the same way for the
 * converted app and for the original under `next start`
 * (docs/NEXTJS_MIGRATION_PLAN.md, "How we know it works"; docs/BEYOND_NEXT_PLAN.md, "Proof").
 *
 * - Hydration: every console error and uncaught page error while the page
 *   loads and settles, with React's hydration failures picked out.
 * - JavaScript: every script the page loads before its `load` event, raw
 *   and gzipped (gzipped here, with Bun.gzipSync, so a server's own
 *   compression settings do not decide the number). Scripts fetched after
 *   `load` are prefetches of other pages, which both frameworks do and
 *   which are not this page's cost.
 * - Text: the page's visible text, whitespace collapsed, to compare.
 * - Time to first byte: the median of several requests after a warm-up. */

import { chromium, type Browser } from 'playwright';

export type PageVisit = {
	consoleErrors: string[];
	hydrationErrors: string[];
	jsFiles: number;
	jsGzip: number;
	jsRaw: number;
	pageErrors: string[];
	status: number;
	text: string;
};

const HYDRATION =
	/hydrat|did not match|server rendered HTML|Minified React error #(418|423|425)/iu;
const SETTLE_MS = 1_500;
const NAVIGATION_TIMEOUT_MS = 30_000;
const TTFB_SAMPLES = 5;
const MAX_MESSAGES = 5;

let shared: Browser | undefined;

type ScriptSize = { gzip: number; raw: number };

const browser = async () => {
	shared ??= await chromium.launch({ headless: true });

	return shared;
};

export const closeBrowser = async () => {
	await shared?.close();
	shared = undefined;
};

const collapse = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** How alike two pages' visible text is: shared words over all words.
 *  Digits are masked first, so a clock, a counter or a generated id that
 *  differs between two loads of the same page is not a difference. */
export const textSimilarity = (left: string, right: string) => {
	const words = (text: string) =>
		new Set(
			text.toLowerCase().replace(/\d+/gu, '#').split(' ').filter(Boolean)
		);
	const leftWords = words(left);
	const rightWords = words(right);
	if (leftWords.size === 0 && rightWords.size === 0) return 1;
	const common = [...leftWords].filter((word) => rightWords.has(word)).length;

	return common / new Set([...leftWords, ...rightWords]).size;
};

/** Median milliseconds to the response headers, after one warm-up.
 *  Requests go one after another: concurrent ones would time each other. */
export const timeToFirstByte = async (url: string) => {
	const once = async () => {
		const started = performance.now();
		const response = await fetch(url, {
			redirect: 'manual',
			signal: AbortSignal.timeout(NAVIGATION_TIMEOUT_MS)
		});
		const elapsed = performance.now() - started;
		await response.arrayBuffer().catch(() => undefined);

		return elapsed;
	};
	await once().catch(() => undefined);
	const samples = await Array.from({ length: TTFB_SAMPLES }).reduce<
		Promise<number[]>
	>(
		async (previous) => [
			...(await previous),
			await once().catch(() => Number.NaN)
		],
		Promise.resolve([])
	);
	const sorted = samples
		.filter((sample) => Number.isFinite(sample))
		.sort((left, right) => left - right);

	return sorted[Math.floor(sorted.length / 2)] ?? null;
};

/** Loads `url` in a fresh context and reports what it cost and what broke. */
export const visitPage = async (url: string) => {
	const context = await (await browser()).newContext();
	const page = await context.newPage();
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	const scripts: Promise<ScriptSize>[] = [];
	let loaded = false;
	const { origin } = new URL(url);
	page.on('console', (message) => {
		if (message.type() === 'error') consoleErrors.push(message.text());
	});
	page.on('pageerror', (error) => pageErrors.push(error.message));
	page.on('response', (response) => {
		if (loaded || response.request().resourceType() !== 'script') return;
		if (!response.url().startsWith(origin)) return;
		scripts.push(
			response.body().then(
				(body) => ({
					gzip: Bun.gzipSync(new Uint8Array(body)).byteLength,
					raw: body.byteLength
				}),
				() => ({ gzip: 0, raw: 0 })
			)
		);
	});
	let status = 0;
	try {
		const response = await page.goto(url, {
			timeout: NAVIGATION_TIMEOUT_MS,
			waitUntil: 'load'
		});
		loaded = true;
		status = response?.status() ?? 0;
		await page.waitForTimeout(SETTLE_MS);
	} catch (error) {
		loaded = true;
		pageErrors.push(error instanceof Error ? error.message : String(error));
	}
	const text = await page
		.evaluate(() => document.body?.innerText ?? '')
		.catch(() => '');
	const sizes = await Promise.all(scripts);
	await context.close();
	const errors = [...consoleErrors, ...pageErrors];
	const visit: PageVisit = {
		consoleErrors: consoleErrors.slice(0, MAX_MESSAGES),
		hydrationErrors: errors
			.filter((message) => HYDRATION.test(message))
			.slice(0, MAX_MESSAGES),
		jsFiles: sizes.length,
		jsGzip: sizes.reduce((sum, size) => sum + size.gzip, 0),
		jsRaw: sizes.reduce((sum, size) => sum + size.raw, 0),
		pageErrors: pageErrors.slice(0, MAX_MESSAGES),
		status,
		text: collapse(text)
	};

	return visit;
};
