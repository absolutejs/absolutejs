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

type Probe = {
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
		if (!flags.has(flag)) rest.push(flag);
		else take(flag, args[++index]);
	}
	if (!values.size) return { options: parseDoctorArgs(args, 'framework') };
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
	const ready = values.get('--ready');
	const arrived = values.get('--arrived');
	const path = values.get('--navigate');
	if (arrived && !path)
		throw new DoctorError('Use --arrived with --navigate.');
	const navigate = path ? URL.parse(path, url) : undefined;
	if (
		path &&
		(!path.startsWith('/') ||
			path.startsWith('//') ||
			!navigate ||
			navigate.origin !== url.origin ||
			navigate.username ||
			navigate.password ||
			navigate.pathname + navigate.search === url.pathname + url.search)
	)
		throw new DoctorError(
			'Use a different same-origin route beginning with / for --navigate.'
		);
	const probe: Probe = {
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

const inspect = async (page: Page, probe: Probe) => {
	page.setDefaultTimeout(TIMEOUT);
	page.setDefaultNavigationTimeout(TIMEOUT);
	const { collect, inspectIslands } = observe(page);
	const response = await page.goto(probe.url.href, { waitUntil: 'load' });
	if (!response?.ok() || new URL(page.url()).origin !== probe.url.origin)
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
	if (new URL(page.url()).origin !== probe.url.origin)
		checks.push(
			finding(
				'Browser origin',
				false,
				'The page left the requested origin.'
			)
		);
	if (probe.navigate && checks.every((check) => check.status === 'ok')) {
		const navigation = await navigateTo(page, probe.navigate);
		checks.push(navigation);
		if (navigation.status === 'ok' && probe.arrived)
			checks.push(
				await readyCheck(page, probe.arrived, 'Destination readiness')
			);
		await inspectIslands();
	}
	checks.push(...collect());

	return checks;
};

const boundedInspection = async (page: Page, probe: Probe) => {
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
export const browserChecks = async (probe: Probe) => {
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
		const page = await browser.newPage({ acceptDownloads: false });

		return await boundedInspection(page, probe);
	} catch {
		if (!browser)
			return [
				finding(
					'Browser driver',
					false,
					'Chromium could not start. Run bunx playwright install chromium and check system dependencies.'
				)
			];

		return [
			finding(
				'Browser page',
				false,
				'Chromium could not finish the check. Verify the server, TLS and page load time.'
			)
		];
	} finally {
		await browser?.close().catch(() => undefined);
	}
};
