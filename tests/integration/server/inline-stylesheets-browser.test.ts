import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { getAvailablePort } from '../../helpers/ports';

/* `inlineStylesheets: true` on the example app, built and served the way
 * production runs it. Every framework's page has to arrive with its own
 * stylesheet in a `<style>` and its link switched off, and has to hydrate
 * without an error: React hydrates the whole document, so a page whose
 * `<link>` it rendered had been replaced outright would fail hydration and
 * be re-rendered on the client. */

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..');
const CLI_PATH = resolve(PROJECT_ROOT, 'src', 'cli', 'index.ts');
const SERVER_ENTRY = resolve(PROJECT_ROOT, 'example', 'server.ts');
const START_BUDGET_MS = 30_000;
const POLL_INTERVAL_MS = 50;
const HYDRATION_SETTLE_MS = 1_500;
const PAGES = ['/', '/react', '/svelte', '/vue', '/angular', '/htmx'];
const HYDRATED_PAGES = ['/react', '/svelte', '/vue', '/angular'];
const LOCAL_STYLESHEET_LINK = /<link\b[^>]*\brel="stylesheet"[^>]*>/g;

const readOutput = (stream: ReturnType<typeof Bun.spawn>['stdout']) =>
	typeof stream === 'number' || stream === undefined
		? Promise.resolve('')
		: new Response(stream).text();

const tryFetch = async (url: string) => {
	try {
		return await fetch(url, { signal: AbortSignal.timeout(1_000) });
	} catch {
		return null;
	}
};

const waitForServer = async (url: string, exited: Promise<number>) => {
	let exitCode: number | undefined;
	void exited.then((code) => {
		exitCode = code;

		return code;
	});
	const startedAt = performance.now();
	while (performance.now() - startedAt < START_BUDGET_MS) {
		if (exitCode !== undefined)
			throw new Error(`server exited before answering (${exitCode})`);
		const response = await tryFetch(url);
		if (response) return response;
		await Bun.sleep(POLL_INTERVAL_MS);
	}
	throw new Error(`server did not answer within ${START_BUDGET_MS} ms`);
};

const headOf = (html: string) => html.slice(0, html.indexOf('</head>'));

let serverProcess: ReturnType<typeof Bun.spawn> | undefined;
let stagingDir: string | undefined;
let baseUrl = '';

beforeAll(async () => {
	// The build directory has to sit inside the project.
	const stagingRoot = resolve(PROJECT_ROOT, '.test-builds');
	await mkdir(stagingRoot, { recursive: true });
	stagingDir = await mkdtemp(join(stagingRoot, 'inline-stylesheets-'));
	const outdir = join(stagingDir, 'out');
	const configPath = join(stagingDir, 'absolute.config.ts');
	await writeFile(
		configPath,
		`import base from '../../example/absolute.config';\n\nexport default { ...base, inlineStylesheets: true };\n`
	);
	const env: Record<string, string | undefined> = {
		...process.env,
		FORCE_COLOR: '0',
		NODE_ENV: 'production',
		TELEMETRY_OFF: '1'
	};

	const prepare = Bun.spawn(
		[
			process.execPath,
			'run',
			CLI_PATH,
			'prepare',
			SERVER_ENTRY,
			'--outdir',
			outdir,
			'--config',
			configPath
		],
		{ cwd: PROJECT_ROOT, env, stderr: 'pipe', stdout: 'pipe' }
	);
	const [prepareExit, prepareStdout, prepareStderr] = await Promise.all([
		prepare.exited,
		readOutput(prepare.stdout),
		readOutput(prepare.stderr)
	]);
	if (prepareExit !== 0)
		throw new Error(`prepare failed:\n${prepareStdout}\n${prepareStderr}`);

	const port = await getAvailablePort();
	serverProcess = Bun.spawn([process.execPath, join(outdir, 'server.js')], {
		cwd: PROJECT_ROOT,
		env: {
			...env,
			ABSOLUTE_BUILD_DIR: outdir,
			ABSOLUTE_INSTANCE_MANAGED: '1',
			HOST: '127.0.0.1',
			PORT: String(port)
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	baseUrl = `http://127.0.0.1:${port}`;
	await waitForServer(`${baseUrl}/`, serverProcess.exited).catch(
		async (error) => {
			serverProcess?.kill();
			const [stdout, stderr] = await Promise.all([
				readOutput(serverProcess?.stdout),
				readOutput(serverProcess?.stderr)
			]);
			throw new Error(`${error}\n${stdout}\n${stderr}`);
		}
	);
}, 300_000);

afterAll(async () => {
	if (serverProcess) {
		serverProcess.kill();
		await serverProcess.exited;
	}
	if (stagingDir) await rm(stagingDir, { force: true, recursive: true });
});

describe('inlineStylesheets in a production build', () => {
	test('every page carries its stylesheet inline, with the link switched off', async () => {
		const heads = await Promise.all(
			PAGES.map(async (path) => {
				const response = await fetch(`${baseUrl}${path}`);

				return [path, headOf(await response.text())] as const;
			})
		);
		for (const [path, head] of heads) {
			const local = (head.match(LOCAL_STYLESHEET_LINK) ?? []).filter(
				(tag) => /\bhref="\/(?!\/)/.test(tag)
			);
			expect(head, path).toContain('<style');
			// A local stylesheet still linked in a usable way would be a
			// render-blocking request the option exists to remove.
			expect(
				local.filter((tag) => !tag.includes('media="not all"')),
				path
			).toEqual([]);
		}
	});

	test.each(HYDRATED_PAGES)(
		'%s hydrates without an error and uses the inlined rules',
		async (path) => {
			const errors: string[] = [];
			const session = await openPage(`${baseUrl}${path}`, {
				onPage: (page) => {
					page.on('pageerror', (error) => errors.push(error.message));
					page.on('console', (message) => {
						if (message.type() === 'error')
							errors.push(message.text());
					});
				}
			});
			try {
				await Bun.sleep(HYDRATION_SETTLE_MS);
				const { origin } = new URL(baseUrl);
				const sheets = await session.page.evaluate(() => {
					// A cross-origin sheet (the font service) hides its rules.
					const ruleCount = (sheet: CSSStyleSheet) => {
						try {
							return sheet.cssRules.length;
						} catch {
							return 0;
						}
					};

					return [...document.styleSheets].map((sheet) => ({
						href: sheet.href ?? '',
						media: sheet.media.mediaText,
						owner: sheet.ownerNode?.nodeName ?? '',
						rules: ruleCount(sheet)
					}));
				});
				expect(errors, path).toEqual([]);
				expect(
					sheets.some(
						({ owner, rules }) => owner === 'STYLE' && rules > 0
					),
					path
				).toBe(true);
				// Hydration must not switch the link back on. React keeps the
				// switched-off element; Svelte's head hydration claims the
				// `<style>` in the link's place and drops the link.
				expect(
					sheets.filter(
						({ href, media, owner }) =>
							owner === 'LINK' &&
							href.startsWith(origin) &&
							media !== 'not all'
					),
					path
				).toEqual([]);
			} finally {
				await session.close();
			}
		},
		60_000
	);
});
