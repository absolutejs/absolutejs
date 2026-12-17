import { createRequire } from 'node:module';
import { join } from 'node:path';
import type {
	Browser,
	Page,
	Request,
	BrowserType,
	ConsoleMessage
} from 'playwright';
import { DoctorError, parseDoctorArgs } from '@absolutejs/doctor';
import type { Finding } from './frontendDoctor';
import {
	browserPath,
	type BrowserStep,
	type BrowserJourney
} from './browserScenarios';

import { probeObservability } from './observabilityProbe';
type Probe = {
	probeObservability?: boolean;
	scenarios?: string[];
	url: URL;
	ready?: string;
	navigate?: URL;
	arrived?: string;
};

const flags = new Set(['--browser', '--ready', '--navigate', '--arrived']);
const validUrl = (value: string) => {
	const url = URL.parse(value);
	if (
		!url ||
		!['http:', 'https:'].includes(url.protocol) ||
		url.username ||
		url.password
	)
		throw new DoctorError(
			'Use an HTTP or HTTPS browser URL without credentials.'
		);

	return url;
};

export const browserArgs = (args: string[]) => {
	const rest: string[] = [];
	const scenarios: string[] = [];
	const probeFlag = '--probe-observability';
	const live = args.includes(probeFlag);
	if (live && args.indexOf(probeFlag) !== args.lastIndexOf(probeFlag))
		throw new DoctorError('Supply --probe-observability once.');
	const values = new Map<string, string>();
	const take = (flag: string, value: string | undefined) => {
		if (values.has(flag) || !value?.trim() || value.startsWith('-'))
			throw new DoctorError(
				'Supply a single value for each browser option.'
			);
		values.set(flag, value);
	};
	for (let index = 0; index < args.length; index++) {
		const flag = args[index] ?? '';
		if (flag === probeFlag) continue;
		if (flag === '--scenario') scenarios.push(args[++index] ?? '');
		else if (!flags.has(flag)) rest.push(flag);
		else take(flag, args[++index]);
	}
	if (!live && !values.size && !scenarios.length)
		return { options: parseDoctorArgs(args, 'framework') };
	const target = values.get('--browser');
	if (!target)
		throw new DoctorError('Browser options require --browser <url>.');
	if (!rest.includes('--all') && !rest.includes('--framework-only'))
		rest.push('--framework-only');
	const options = parseDoctorArgs(rest, 'framework');
	if (!options.includeFramework || options.fix)
		throw new DoctorError(
			'Browser diagnostics require a read-only framework scan.'
		);
	const url = validUrl(target);
	if (
		live &&
		(!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
			scenarios.length > 1 ||
			scenarios.includes('all'))
	)
		throw new DoctorError(
			'Use --probe-observability only on a loopback test app with at most one named scenario. It submits a synthetic error and replay.'
		);
	if (
		scenarios.length &&
		(values.size !== 1 ||
			url.href !== `${url.origin}/` ||
			scenarios.some((name) => !name || name.startsWith('-')))
	)
		throw new DoctorError(
			'Use --scenario <name> with --browser <origin> and no inline steps.'
		);
	const ready = values.get('--ready');
	const arrived = values.get('--arrived');
	const path = values.get('--navigate');
	if (arrived && !path)
		throw new DoctorError('Use --arrived with --navigate.');
	const navigate = path ? browserPath(url, path, url) : undefined;
	const probe: Probe = {
		...(live ? { probeObservability: true } : {}),
		...(scenarios.length ? { scenarios } : {}),
		url,
		...(navigate ? { navigate } : {}),
		...(ready ? { ready } : {}),
		...(arrived ? { arrived } : {})
	};

	return { options, probe };
};

const TIMEOUT = 10000;
const SESSION_LIMIT = 60000;
const SETTLE = 500;
const assetKinds = new Set([
	'script',
	'stylesheet',
	'image',
	'font',
	'media',
	'manifest',
	'texttrack'
]);
const mismatch =
	/hydration[_ -]?(?:failed|mismatch|error)|(?:failed to hydrate|error while hydrating|hydrated but|hydration completed but contains mismatches)|minified react error #(?:418|419|422|423|425)\b|NG05(?:0\d|10)\b|hydration.{0,80}(?:mismatch|failed)|did not match.{0,80}server/iu;

const finding = (label: string, passed: boolean, detail: string): Finding => ({
	detail,
	label,
	status: passed ? 'ok' : 'fail'
});

// Keep untrusted console output, URLs, query strings and exception text out of reports.
const observe = (page: Page) => {
	let hydration = 0;
	let exceptions = 0;
	let consoleErrors = 0;
	const failed = new Map<string, number>();
	const record = (request: Request, status: string) => {
		const kind = request.resourceType();
		if (!assetKinds.has(kind)) return;
		const key = `${kind} ${status}`;
		failed.set(key, (failed.get(key) ?? 0) + 1);
	};
	page.on('requestfailed', (request) => record(request, 'network error'));
	page.on('response', (response) => {
		if (response.status() >= 400)
			record(response.request(), String(response.status()));
	});
	page.on('pageerror', (error) => {
		if (mismatch.test(error.message)) hydration++;
		else exceptions++;
	});
	page.on('console', (message: ConsoleMessage) => {
		if (!['error', 'warning'].includes(message.type())) return;
		if (mismatch.test(message.text())) hydration++;
		else if (
			message.type() === 'error' &&
			!message.text().startsWith('Failed to load resource:')
		)
			consoleErrors++;
	});
	let islands = 0;
	const inspectIslands = async () => {
		islands = Math.max(
			islands,
			await page.locator('[data-island="true"][data-error]').count()
		);
	};
	const collect = () => {
		const assets = [...failed]
			.map(([key, count]) => `${String(count)} × ${key}`)
			.join(', ');

		return [
			finding(
				'Browser hydration',
				hydration + islands === 0,
				hydration + islands === 0
					? 'No hydration errors observed.'
					: `${String(hydration)} mismatch reports and ${String(
							islands
						)} failed islands. Inspect the browser console and server markup.`
			),
			finding(
				'Browser runtime',
				exceptions + consoleErrors === 0,
				`${String(exceptions)} uncaught exceptions and ${String(
					consoleErrors
				)} console errors.`
			),
			finding(
				'Browser assets',
				!failed.size,
				assets
					? `${assets}. Inspect the Network panel for failed assets.`
					: 'No failed asset requests observed.'
			)
		];
	};

	return { collect, inspectIslands };
};

const readyCheck = async (page: Page, selector: string, label: string) => {
	try {
		await page
			.locator(`css=${selector}`)
			.first()
			.waitFor({ state: 'visible' });

		return finding(label, true, 'The requested marker appeared.');
	} catch {
		return finding(
			label,
			false,
			'The requested CSS marker did not become visible. Check the selector and client startup.'
		);
	}
};

const navigateTo = async (page: Page, destination: URL) => {
	const label = 'Client navigation';
	try {
		const link = await page.evaluateHandle(
			(href) =>
				Array.from(document.links).find(
					(element) =>
						element instanceof HTMLAnchorElement &&
						element.href === href &&
						!element.hasAttribute('download') &&
						(!element.target || element.target === '_self') &&
						element.getClientRects().length > 0
				),
			destination.href
		);
		const anchor = link.asElement();
		if (!anchor)
			return finding(
				label,
				false,
				'No visible same-tab link to the requested route.'
			);
		const initial = await page.evaluate(() => performance.timeOrigin);
		await anchor.click();
		await page.waitForURL((current) => current.href === destination.href, {
			waitUntil: 'domcontentloaded'
		});
		await Bun.sleep(SETTLE);
		const same =
			(await page.evaluate(() => performance.timeOrigin)) === initial;
		if (page.url() !== destination.href)
			return finding(
				label,
				false,
				'The route redirected away from the expected destination.'
			);

		return finding(
			label,
			same,
			same
				? 'The link changed routes in the same document.'
				: 'The link loaded a new document. Check client routing and link interception.'
		);
	} catch {
		return finding(
			label,
			false,
			'Could not activate the link or reach the expected route within the timeout.'
		);
	}
};

const inspect = async (page: Page, probe: BrowserJourney) => {
	page.setDefaultTimeout(TIMEOUT);
	page.setDefaultNavigationTimeout(TIMEOUT);
	const { collect, inspectIslands } = observe(page);
	const response = await page.goto(probe.url.href, { waitUntil: 'load' });
	if (
		!response?.ok() ||
		new URL(page.url()).origin !== probe.url.origin ||
		(probe.name && page.url() !== probe.url.href)
	)
		return [
			finding(
				'Browser page',
				false,
				'Expected a successful same-origin document. Check HTTP status and redirects.'
			)
		];
	const checks = [
		finding('Browser page', true, 'Chromium loaded a same-origin document.')
	];
	if (probe.ready)
		checks.push(await readyCheck(page, probe.ready, 'Client readiness'));
	await Bun.sleep(SETTLE);
	await inspectIslands();
	if (
		new URL(page.url()).origin !== probe.url.origin ||
		(probe.name && page.url() !== probe.url.href)
	)
		checks.push(
			finding(
				'Browser origin',
				false,
				'The page left the requested location.'
			)
		);
	if (probe.name) checks.push(...collect());
	const follow = async (step: BrowserStep, number: number) => {
		const result = [await navigateTo(page, step.navigate)];
		if (result[0]?.status === 'ok' && step.arrived)
			result.push(
				await readyCheck(page, step.arrived, 'Destination readiness')
			);
		await inspectIslands();
		if (page.url() !== step.navigate.href && result[0]?.status === 'ok')
			result.push(
				finding(
					'Client navigation',
					false,
					'The page left the expected route.'
				)
			);
		if (probe.name) result.push(...collect());

		return result.map((entry) =>
			probe.name
				? {
						...entry,
						label: `Step ${String(number)} ${entry.label}`,
						step: number
					}
				: entry
		);
	};
	let number = 0;
	for (const step of probe.steps) {
		if (checks.some((check) => check.status === 'fail')) break;
		// eslint-disable-next-line no-await-in-loop -- Each link depends on the previous page.
		checks.push(...(await follow(step, ++number)));
	}
	if (
		probe.probeObservability &&
		checks.every((entry) => entry.status === 'ok') &&
		collect().every((entry) => entry.status === 'ok')
	) {
		checks.push(await probeObservability(page, probe.url));
	}
	if (!probe.name) checks.push(...collect());

	return checks;
};

const boundedInspection = async (page: Page, probe: BrowserJourney) => {
	// Bound the session even if a page blocks JavaScript evaluation indefinitely.
	const watchdog = setTimeout(() => {
		void page.close().catch(() => undefined);
	}, SESSION_LIMIT);
	try {
		return await inspect(page, probe);
	} finally {
		clearTimeout(watchdog);
	}
};
const runJourney = async (browser: Browser, probe: BrowserJourney) => {
	const page = await browser.newPage({ acceptDownloads: false });
	try {
		return await boundedInspection(page, probe);
	} finally {
		await page.close().catch(() => undefined);
	}
};
const reportJourney = async (browser: Browser, probe: BrowserJourney) => {
	try {
		return await runJourney(browser, probe);
	} catch {
		return [
			finding(
				'Browser page',
				false,
				'Chromium could not finish the check. Verify the server, TLS and page load time.'
			)
		];
	}
};
export const browserChecks = (probe: Probe) =>
	runBrowserJourneys([
		{
			url: probe.url,
			...(probe.probeObservability ? { probeObservability: true } : {}),
			...(probe.ready ? { ready: probe.ready } : {}),
			steps: probe.navigate
				? [
						{
							navigate: probe.navigate,
							...(probe.arrived ? { arrived: probe.arrived } : {})
						}
					]
				: []
		}
	]);
const runSerially = async (browser: Browser, plans: BrowserJourney[]) => {
	const checks: Finding[] = [];
	const run = async (plan: BrowserJourney) => {
		const results = await reportJourney(browser, plan);

		return results.map((entry) =>
			plan.name
				? {
						...entry,
						label: `${plan.name} / ${entry.label}`,
						scenario: plan.name
					}
				: entry
		);
	};
	for (const plan of plans) {
		// eslint-disable-next-line no-await-in-loop -- Use one isolated context at a time.
		checks.push(...(await run(plan)));
	}

	return checks;
};

export const runBrowserJourneys = async (plans: BrowserJourney[]) => {
	let chromium: BrowserType;
	try {
		const fromProject = createRequire(join(process.cwd(), 'package.json'));
		({ chromium } = fromProject('playwright'));
	} catch {
		return [
			finding(
				'Browser driver',
				false,
				'Install Playwright in this project with bun add -d playwright and run bunx playwright install chromium.'
			)
		];
	}
	let browser: Browser | undefined;
	try {
		browser = await chromium.launch({ headless: true, timeout: TIMEOUT });

		return await runSerially(browser, plans);
	} catch {
		return [
			finding(
				'Browser driver',
				false,
				'Chromium could not start. Run bunx playwright install chromium and check system dependencies.'
			)
		];
	} finally {
		await browser?.close().catch(() => undefined);
	}
};
