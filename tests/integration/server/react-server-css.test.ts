import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

/* Stylesheets of React Server Components pages and file routes
 * (docs/REACT_SERVER_COMPONENTS_PLAN.md, Phase 5) under `absolute start`
 * and `absolute dev`: a root layout's globals.css with Tailwind through
 * PostCSS, a CSS module in a server component, a CSS module and a plain
 * stylesheet in a "use client" component, a route with a stylesheet of
 * its own, and a `pages/` page importing a stylesheet from outside the
 * RSC directory. Each is linked in `<head>`, only on the pages whose
 * modules import it, once per stylesheet.
 *
 * react-server-dom-webpack is a peer the application installs. When the
 * repo's node_modules has no copy, point ABSOLUTE_TEST_REACT_SERVER_DOM at
 * an unpacked react-server-dom-webpack package matching react's version. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const FIXTURE = join(repoRoot, 'tests', 'fixtures', 'react-server-css');
const PROD_PORT = 4562;
const DEV_PORT = 4563;

const resolveFlightPackage = () => {
	const configured = process.env.ABSOLUTE_TEST_REACT_SERVER_DOM;
	if (configured) return existsSync(configured) ? configured : undefined;
	try {
		return dirname(
			Bun.resolveSync('react-server-dom-webpack/package.json', repoRoot)
		);
	} catch {
		return undefined;
	}
};
const flightPackage = resolveFlightPackage();

const CONFIG_TS = `import tailwindcss from '@tailwindcss/postcss';
import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	fileRoutes: true,
	postcss: { plugins: [tailwindcss()] },
	reactServerComponentsDirectory: './rsc'
});
`;

const SERVER_TS = `import { Elysia } from 'elysia';
import { asset, fileRoutes, networking, prepare } from '@absolutejs/absolute';
import { handleReactServerPageRequest } from '@absolutejs/absolute/react';
import { routeTree } from './src/routes.gen';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.use(fileRoutes(routeTree, manifest))
	.get('/plain', () =>
		handleReactServerPageRequest({ page: asset(manifest, 'PlainRSC') })
	)
	.get('/manifest', () => manifest)
	.use(networking);
`;

/* As in react-server-file-routes.test.ts: link the repo's packages, the
 * checkout as @absolutejs/absolute, and copy the Flight runtime so it
 * resolves react-dom from the project. */
const prepareProject = async (projectRoot: string, flightDir: string) => {
	await cp(FIXTURE, projectRoot, {
		recursive: true,
		filter: (source) =>
			!/[\\/](?:node_modules|build|\.absolutejs)([\\/]|$)/.test(source)
	});
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter(
				(name) =>
					name !== '@absolutejs' &&
					name !== '.bin' &&
					name !== 'react-server-dom-webpack'
			)
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(repoRoot, join(target, '@absolutejs', 'absolute')),
		cp(flightDir, join(target, 'react-server-dom-webpack'), {
			recursive: true
		})
	]);
	await writeFile(join(projectRoot, 'absolute.config.ts'), CONFIG_TS);
	await writeFile(join(projectRoot, 'server.ts'), SERVER_TS);
};

const waitForServer = async (port: number) => {
	for (let attempt = 0; attempt < 240; attempt++) {
		try {
			const response = await fetch(`http://localhost:${port}/manifest`);
			if (response.ok) return;
		} catch {
			// not listening yet
		}
		await Bun.sleep(250);
	}
	throw new Error(`server on ${port} did not start`);
};

type RunningServer = { log: () => Promise<string>; stop: () => Promise<void> };

const startServer = (
	projectRoot: string,
	command: 'dev' | 'start',
	port: number
) => {
	const proc = Bun.spawn(['bun', CLI_ENTRY, command, 'server.ts'], {
		cwd: projectRoot,
		env: {
			...process.env,
			ABSOLUTE_PORT: String(port),
			FORCE_COLOR: '0',
			NODE_ENV: command === 'start' ? 'production' : 'development',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'pipe',
		stdin: 'pipe',
		stdout: 'pipe'
	});
	const output = Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);
	const running: RunningServer = {
		log: async () => Bun.stripANSI((await output).join('\n')),
		stop: async () => {
			proc.kill();
			await proc.exited;
		}
	};

	return running;
};

/* A page, the stylesheets its `<head>` links and their contents. */
type StyledPage = {
	body: string;
	css: Record<string, string>;
	head: string;
	links: string[];
	status: number;
};

// React writes a stylesheet resource as `<link href rel data-precedence>`.
const LINK_PATTERN = /<link\b[^>]*\bdata-precedence="default"[^>]*>/g;
const HREF_PATTERN = /\bhref="([^"]+)"/;

const fetchStyledPage = async (port: number, path: string) => {
	const response = await fetch(`http://localhost:${port}${path}`, {
		headers: { accept: 'text/html' }
	});
	const body = await response.text();
	const head = body.slice(0, Math.max(0, body.indexOf('</head>')));
	const links = [...head.matchAll(LINK_PATTERN)]
		.filter(([tag]) => tag.includes('rel="stylesheet"'))
		.map(([tag]) => tag.match(HREF_PATTERN)?.[1] ?? '');
	const css: Record<string, string> = {};
	await Promise.all(
		links.map(async (href) => {
			const sheet = await fetch(`http://localhost:${port}${href}`);
			css[href] = sheet.ok ? await sheet.text() : `HTTP ${sheet.status}`;
		})
	);
	const page: StyledPage = {
		body,
		css,
		head,
		links,
		status: response.status
	};

	return page;
};

type ComputedStyles = Record<string, string>;

type BrowserCheck = {
	after: string | null;
	before: string | null;
	errors: string[];
	styles: ComputedStyles;
};

/* Reads computed styles as first painted, then clicks the counter: the
 * click changing it proves the client component hydrated. */
const checkInBrowser = async (
	port: number,
	path: string,
	expected: string,
	read: Record<string, [testId: string, property: string]>
) => {
	const errors: string[] = [];
	const session = await openPage(`http://localhost:${port}${path}`, {
		consoleLog: (message) => {
			if (/error|refused|violat|mismatch/i.test(message))
				errors.push(message);
		}
	});
	try {
		session.page.on('pageerror', (error) => errors.push(error.message));
		const styles: ComputedStyles = {};
		for (const [name, [testId, property]] of Object.entries(read))
			styles[name] = await session.page.evaluate(
				([id, prop]) => {
					const element =
						id === 'body'
							? document.body
							: document.querySelector(`[data-testid="${id}"]`);

					return element
						? getComputedStyle(element).getPropertyValue(prop)
						: 'missing';
				},
				[testId, property] as const
			);
		const counter = session.page.getByTestId('counter');
		const before = await counter.textContent();
		await counter.click();
		await session.page.waitForFunction(
			(text) =>
				document.querySelector('[data-testid="counter"]')
					?.textContent === text,
			expected,
			{ timeout: 10_000 }
		);
		const check: BrowserCheck = {
			after: await counter.textContent(),
			before,
			errors,
			styles
		};

		return check;
	} finally {
		await session.close();
	}
};

const HOME_STYLES: Record<string, [string, string]> = {
	bodyColor: ['body', 'color'],
	buttonColor: ['counter', 'color'],
	buttonFontStyle: ['counter', 'font-style'],
	frameBorder: ['counter-frame', 'border-top-color'],
	tailwindDecoration: ['tailwind', 'text-decoration-line'],
	titleColor: ['title', 'color']
};

const PLAIN_STYLES: Record<string, [string, string]> = {
	buttonColor: ['counter', 'color'],
	headingColor: ['plain', 'color']
};

type DevEdits = { moduleEdit?: StyledPage; outsideEdit?: StyledPage };

const refetchUntil = async (
	port: number,
	path: string,
	done: (page: StyledPage) => boolean
) => {
	for (let attempt = 0; attempt < 80; attempt++) {
		const page = await fetchStyledPage(port, path);
		if (done(page)) return page;
		await Bun.sleep(250);
	}

	return undefined;
};

const someSheetContains = (page: StyledPage, text: string) =>
	Object.values(page.css).some((css) => css.includes(text));

/* Under `absolute dev`: an edited CSS module, and an edited stylesheet
 * outside the RSC directory, show on the next request. */
const editWhileRunning = async (projectRoot: string, port: number) => {
	const modulePath = join(projectRoot, 'rsc', 'routes', 'page.module.css');
	await writeFile(
		modulePath,
		(await readFile(modulePath, 'utf8')).replace(
			'color:',
			'letter-spacing: 7px;\n\tcolor:'
		)
	);
	const moduleEdit = await refetchUntil(port, '/', (page) =>
		someSheetContains(page, 'letter-spacing: 7px')
	);
	const plainPath = join(projectRoot, 'styles', 'plain.css');
	await writeFile(
		plainPath,
		(await readFile(plainPath, 'utf8')).replace(
			'color:',
			'letter-spacing: 9px;\n\tcolor:'
		)
	);
	const outsideEdit = await refetchUntil(port, '/plain', (page) =>
		someSheetContains(page, 'letter-spacing: 9px')
	);
	const edits: DevEdits = { moduleEdit, outsideEdit };

	return edits;
};

type ModeResult = {
	devEdits?: DevEdits;
	home: StyledPage;
	homeBrowser: BrowserCheck;
	log: string;
	other: StyledPage;
	plain: StyledPage;
	plainBrowser: BrowserCheck;
};

const runMode = async (
	projectRoot: string,
	command: 'dev' | 'start',
	port: number
) => {
	const server = startServer(projectRoot, command, port);
	try {
		await waitForServer(port);
		const [home, other, plain] = await Promise.all([
			fetchStyledPage(port, '/'),
			fetchStyledPage(port, '/other'),
			fetchStyledPage(port, '/plain')
		]);
		const homeBrowser = await checkInBrowser(
			port,
			'/',
			'Count: 2',
			HOME_STYLES
		);
		const plainBrowser = await checkInBrowser(
			port,
			'/plain',
			'Count: 8',
			PLAIN_STYLES
		);
		const devEdits =
			command === 'dev'
				? await editWhileRunning(projectRoot, port)
				: undefined;
		await server.stop();
		const result: ModeResult = {
			devEdits,
			home,
			homeBrowser,
			log: await server.log(),
			other,
			plain,
			plainBrowser
		};

		return result;
	} catch (error) {
		await server.stop();
		console.error(await server.log());
		throw error;
	}
};

let root = '';
let prod: ModeResult | undefined;
let dev: ModeResult | undefined;

const MODES = [
	['production', () => prod],
	['dev', () => dev]
] as const;

const linkTo = (page: StyledPage | undefined, file: string) =>
	page?.links.find((href) => href.includes(`/${file}.`));

const classOf = (body: string | undefined, testId: string) =>
	body?.match(new RegExp(`class="([^"]+)" data-testid="${testId}"`))?.[1] ??
	'';

describe.skipIf(!flightPackage)('React Server Components CSS', () => {
	beforeAll(async () => {
		if (!flightPackage) return;
		await ensureDistBuild();
		root = await mkdtemp(join(tmpdir(), 'absolute-rsc-css-'));
		await prepareProject(root, flightPackage);
		prod = await runMode(root, 'start', PROD_PORT);
		dev = await runMode(root, 'dev', DEV_PORT);
	}, 600_000);

	afterAll(async () => {
		if (root) await rm(root, { force: true, recursive: true });
	});

	test('dev: an edited CSS module shows on the next request', () => {
		expect(dev?.devEdits?.moduleEdit).toBeDefined();
	});

	test('dev: an edited stylesheet outside the RSC directory shows on the next request', () => {
		expect(dev?.devEdits?.outsideEdit).toBeDefined();
	});

	for (const [label, result] of MODES)
		describe(label, () => {
			test("the root layout's globals.css is linked in <head>, before the page's own stylesheets", () => {
				const home = result()?.home;
				expect(home?.status).toBe(200);
				const globals = linkTo(home, 'globals.css');
				const pageModule = linkTo(home, 'page.module.css');
				expect(globals).toBeDefined();
				expect(pageModule).toBeDefined();
				expect(home?.links.indexOf(globals ?? '')).toBeLessThan(
					home?.links.indexOf(pageModule ?? '') ?? -1
				);
				// Before any content: in <head>, ahead of the body.
				expect(home?.head).toContain(globals ?? 'missing');
			});

			test('every linked stylesheet is served', () => {
				for (const page of [
					result()?.home,
					result()?.other,
					result()?.plain
				])
					for (const css of Object.values(page?.css ?? {}))
						expect(css).not.toStartWith('HTTP ');
			});

			test('Tailwind runs through PostCSS: utilities used by server and client components are generated', () => {
				const globals =
					result()?.home.css[
						linkTo(result()?.home, 'globals.css') ?? ''
					];
				expect(globals).toContain('.underline');
				expect(globals).toContain('.italic');
			});

			test("a server component's CSS module class names match its stylesheet", () => {
				const home = result()?.home;
				const titleClass = classOf(home?.body, 'title');
				expect(titleClass).toMatch(/^title_/);
				expect(
					home?.css[linkTo(home, 'page.module.css') ?? '']
				).toContain(`.${titleClass}`);
			});

			test("a client component's CSS module and plain stylesheet are linked", () => {
				const home = result()?.home;
				const [buttonClass] = classOf(home?.body, 'counter').split(' ');
				expect(buttonClass).toMatch(/^button_/);
				expect(
					home?.css[linkTo(home, 'Counter.module.css') ?? '']
				).toContain(`.${buttonClass}`);
				expect(home?.css[linkTo(home, 'counter.css') ?? '']).toContain(
					'.counter-frame'
				);
			});

			test('a route links only the stylesheets its own modules import', () => {
				const current = result();
				const other = current?.other;
				expect(other?.status).toBe(200);
				expect(linkTo(other, 'other.css')).toBeDefined();
				expect(linkTo(other, 'page.module.css')).toBeUndefined();
				expect(linkTo(other, 'Counter.module.css')).toBeUndefined();
				expect(linkTo(current?.home, 'other.css')).toBeUndefined();
				// A shared stylesheet is one asset.
				expect(linkTo(other, 'globals.css')).toBe(
					linkTo(current?.home, 'globals.css')
				);
				for (const page of [current?.home, other])
					expect(new Set(page?.links).size).toBe(
						page?.links.length ?? -1
					);
			});

			test('a pages/ page links its stylesheet from outside the RSC directory and its client component styles', () => {
				const plain = result()?.plain;
				expect(plain?.status).toBe(200);
				expect(plain?.css[linkTo(plain, 'plain.css') ?? '']).toContain(
					'.plain-heading'
				);
				expect(linkTo(plain, 'Counter.module.css')).toBeDefined();
				expect(linkTo(plain, 'globals.css')).toBeUndefined();
			});

			test('the styles apply in the browser and the client components still hydrate', () => {
				const current = result();
				expect(current?.homeBrowser.styles).toEqual({
					bodyColor: 'rgb(11, 22, 33)',
					buttonColor: 'rgb(30, 60, 90)',
					buttonFontStyle: 'italic',
					frameBorder: 'rgb(1, 100, 200)',
					tailwindDecoration: 'underline',
					titleColor: 'rgb(200, 10, 20)'
				});
				expect(current?.homeBrowser.before).toBe('Count: 1');
				expect(current?.homeBrowser.after).toBe('Count: 2');
				expect(current?.homeBrowser.errors).toEqual([]);
				expect(current?.plainBrowser.styles).toEqual({
					buttonColor: 'rgb(30, 60, 90)',
					headingColor: 'rgb(120, 0, 120)'
				});
				expect(current?.plainBrowser.after).toBe('Count: 8');
				expect(current?.plainBrowser.errors).toEqual([]);
			});
		});
});
