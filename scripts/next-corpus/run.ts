/* The corpus acceptance run (docs/NEXTJS_MIGRATION_PLAN.md, "How we know
 * it works"): convert each example, install it against a packed build of
 * this checkout, build it, start it, and crawl it from `/`.
 *
 *   bun scripts/next-corpus/run.ts <examples dir> <work dir> <framework .tgz> [name…]
 *
 * Prints one JSON line per example and a summary, and appends each line to
 * `<work dir>/results.jsonl` (report.ts turns that into the committed report).
 * Pages Router examples by default; NEXT_CORPUS_ROUTER=app runs the App Router ones.
 *
 * Each page that answers is then loaded in a browser (proof.ts): console and
 * hydration errors, the JavaScript it loads, its visible text and its time to
 * first byte. Build time and dev start (spawn to the first page served) are
 * timed too.
 *
 * NEXT_CORPUS_COMPARE=<next version> also builds and starts the original with
 * that Next release and measures the same pages the same way, for the
 * before/after report: text compared, JavaScript, time to first byte, build
 * time and dev start on both. */

import {
	appendFileSync,
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { convertExample } from './convert';
import {
	closeBrowser,
	textSimilarity,
	timeToFirstByte,
	visitPage,
	type PageVisit
} from './proof';

const [examplesDir, workDir, tarball, ...only] = process.argv.slice(2);
if (!examplesDir || !workDir || !tarball)
	throw new Error(
		'usage: run.ts <examples dir> <work dir> <framework .tgz> [name…]'
	);

/* Output goes to files, not pipes: a grandchild that keeps a pipe open
   would leave a read waiting forever. */
/* Every process under `pid`, deepest first. A server's children outlive a
 * killed parent (`next start` forks `next-server`, which renames its own
 * command line, so matching on the directory missed it and every example
 * left a Next server running). */
const descendantsOf = (pid: number): number[] => {
	const listed = Bun.spawnSync([
		'pgrep',
		'-P',
		String(pid)
	]).stdout.toString();
	const children = listed
		.split('\n')
		.map((line) => Number(line.trim()))
		.filter((child) => child > 0);

	return children.flatMap((child) => [...descendantsOf(child), child]);
};
type CorpusServer = {
	pid: number;
	kill: (signal: NodeJS.Signals) => void;
	exited: Promise<number>;
};
const killQuietly = (pid: number) => {
	try {
		process.kill(pid, 'SIGKILL');
	} catch {
		// Already gone.
	}
};
const stopServer = async (server: CorpusServer) => {
	const tree = descendantsOf(server.pid);
	server.kill('SIGKILL');
	tree.forEach(killQuietly);
	await Promise.race([server.exited, Bun.sleep(5_000)]);
};

const run = async (
	command: string[],
	cwd: string,
	timeoutMs: number,
	env: Record<string, string> = { NODE_ENV: 'production' }
) => {
	const log = join(cwd, '.corpus-command.log');
	// Bun.file() as an output writes over the file without truncating it, so
	// a short build log would end in the tail of the longer install log.
	rmSync(log, { force: true });
	const started = performance.now();
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, ...env, NEXT_TELEMETRY_DISABLED: '1' },
		stderr: Bun.file(log),
		stdout: Bun.file(log)
	});
	const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
	const code = await child.exited;
	clearTimeout(timer);

	return {
		code,
		ms: Math.round(performance.now() - started),
		output: await Bun.file(log)
			.text()
			.catch(() => '')
	};
};

const tail = (text: string, lines = 12) =>
	Bun.stripANSI(text).trim().split('\n').slice(-lines).join('\n');

const MAX_CRAWLED_PAGES = 30;
const SERVER_WAIT_ATTEMPTS = 120;

const isCrawlable = (href: string, seen: Map<string, number>) =>
	!href.startsWith('/_') &&
	!/\.[a-z0-9]+$/i.test(href) &&
	!href.startsWith('/api/') &&
	!seen.has(href);

/* One page at a time, in queue order: the crawl stops after 30 pages. */
const crawlNext = async (
	origin: string,
	queue: string[],
	seen: Map<string, number>
) => {
	if (queue.length === 0 || seen.size >= MAX_CRAWLED_PAGES) return;
	const path = queue.shift() ?? '/';
	if (seen.has(path)) {
		await crawlNext(origin, queue, seen);

		return;
	}
	const response = await fetch(`${origin}${path}`, {
		redirect: 'manual',
		signal: AbortSignal.timeout(20_000)
	}).catch(() => undefined);
	seen.set(path, response?.status ?? 0);
	if (
		response &&
		(response.headers.get('content-type') ?? '').includes('text/html')
	) {
		const html = await response.text().catch(() => '');
		const hrefs = [...html.matchAll(/href="(\/[^"#?]*)/g)].map(
			(match) => match[1] ?? ''
		);
		hrefs
			.filter((href) => isCrawlable(href, seen))
			.forEach((href) => queue.push(href));
	}
	await crawlNext(origin, queue, seen);
};

const crawl = async (origin: string, start: string[]) => {
	const seen = new Map<string, number>();
	await crawlNext(origin, [...start], seen);

	return Object.fromEntries(seen);
};

/* Stop waiting once the server has exited (a missing setting, a crash). */
/* `requestTimeoutMs` is long for a dev server, whose first request builds
   the page: a short one would abort and retry that build forever. */
const waitForServer = async (
	origin: string,
	server: Bun.Subprocess,
	attempt = 0,
	requestTimeoutMs = 5_000
): Promise<boolean> => {
	if (attempt >= SERVER_WAIT_ATTEMPTS || server.exitCode !== null)
		return false;
	const isUp = await fetch(origin, {
		signal: AbortSignal.timeout(requestTimeoutMs)
	}).then(
		() => true,
		() => false
	);
	if (isUp) return true;
	await Bun.sleep(500);

	return waitForServer(origin, server, attempt + 1, requestTimeoutMs);
};

/* One page as the browser saw it, without its text (kept for comparing). */
/* The page's text is kept to its first TEXT_SAMPLE characters: enough to
   see what a low similarity is about without serving the page again. */
const TEXT_SAMPLE = 240;

type PageProof = Omit<PageVisit, 'text'> & {
	textSample: string;
	ttfbMs: number | null;
};

type SideResult = {
	build?: boolean;
	buildMs?: number;
	devStartMs?: number | null;
	error?: string;
	install?: boolean;
	proof?: Record<string, PageProof>;
};

type ExampleResult = SideResult & {
	manual?: string[];
	name: string;
	next?: SideResult & { textSimilarity?: Record<string, number> };
	pages?: Record<string, number>;
	ssrErrors?: string[];
};

const MAX_PROVED_PAGES = 8;
const DEV_REQUEST_TIMEOUT_MS = 120_000;
const COMPARE = process.env.NEXT_CORPUS_COMPARE;

let port = 47600;
const results: ExampleResult[] = [];

const staticRoutesOf = (writes: Record<string, string>) =>
	Object.keys(writes)
		.filter(
			(path) =>
				/\/routes\/.*\.[jt]sx$/.test(`/${path}`) &&
				!/\/(layout|error|not-found)\.[jt]sx$/.test(path) &&
				!path.includes('[') &&
				!/(^|\/)_/.test(path) &&
				!/\.(test|spec|stories)\.[jt]sx$/.test(path)
		)
		.map(
			(path) =>
				`/${path
					.replace(/^(src\/)?routes\//, '')
					.replace(/\.[jt]sx$/, '')
					.replace(/(^|\/)index$/, '')}`.replace(/\/$/, '') || '/'
		);

const answered = (pages: Record<string, number>) =>
	Object.entries(pages)
		.filter(([, status]) => status >= 200 && status < 300)
		.map(([path]) => path)
		.slice(0, MAX_PROVED_PAGES);

/* Loads each page in the browser, one at a time; returns their text. */
const provePages = async (
	origin: string,
	paths: string[],
	side: SideResult
) => {
	const proof: Record<string, PageProof> = {};
	const texts: Record<string, string> = {};
	await paths.reduce(async (previous, path) => {
		await previous;
		const { text, ...visit } = await visitPage(`${origin}${path}`);
		texts[path] = text;
		proof[path] = {
			...visit,
			textSample: text.slice(0, TEXT_SAMPLE),
			ttfbMs: await timeToFirstByte(`${origin}${path}`)
		};
	}, Promise.resolve());
	side.proof = proof;

	return texts;
};

/* Spawn to the first `/` answered, for `absolute dev` and `next dev`. */
const timeDevStart = async (command: string[], cwd: string) => {
	port += 1;
	const log = join(cwd, '.corpus-dev.log');
	rmSync(log, { force: true });
	const started = performance.now();
	const server = Bun.spawn(command, {
		cwd,
		env: {
			...process.env,
			NEXT_TELEMETRY_DISABLED: '1',
			NODE_ENV: 'development',
			PORT: String(port)
		},
		stderr: Bun.file(log),
		stdout: Bun.file(log)
	});
	const origin = `http://127.0.0.1:${port}`;
	const isUp = await waitForServer(origin, server, 0, DEV_REQUEST_TIMEOUT_MS);
	const elapsed = isUp ? Math.round(performance.now() - started) : null;
	await stopServer(server);

	return elapsed;
};

const serveAndCrawl = async (
	outputDir: string,
	writes: Record<string, string>,
	result: ExampleResult
) => {
	port += 1;
	const serverLog = join(outputDir, '.corpus-server.log');
	rmSync(serverLog, { force: true });
	const server = Bun.spawn(
		[join(outputDir, 'node_modules/.bin/absolute'), 'start'],
		{
			cwd: outputDir,
			env: { ...process.env, PORT: String(port) },
			stderr: Bun.file(serverLog),
			stdout: Bun.file(serverLog)
		}
	);
	const origin = `http://127.0.0.1:${port}`;
	const isUp = await waitForServer(origin, server);
	result.pages = isUp
		? await crawl(origin, ['/', ...staticRoutesOf(writes)])
		: {};
	const texts = isUp
		? await provePages(origin, answered(result.pages), result)
		: {};
	// `absolute start` runs the server as its own child: stopped with it.
	await stopServer(server);
	const log = await Bun.file(serverLog)
		.text()
		.catch(() => '');
	const errors = [
		// Bun prints a code frame before the message: keep enough to reach it.
		...Bun.stripANSI(log).matchAll(/\[SSR\][^\n]*(?:\n[^\n]*){0,12}/g)
	]
		.map((match) => match[0])
		.slice(0, 3);
	if (!isUp) result.error = tail(log);
	if (errors.length > 0) result.ssrErrors = errors;

	return texts;
};

const convertBuildAndServe = async (
	exampleDir: string,
	outputDir: string,
	result: ExampleResult
) => {
	const plan = convertExample(exampleDir, outputDir);
	result.manual = plan.findings
		.filter((finding) => finding.severity === 'manual')
		.map((finding) => `${finding.file}: ${finding.message}`);
	const pkgPath = join(outputDir, 'package.json');
	const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
	pkg.dependencies['@absolutejs/absolute'] = `file:${tarball}`;
	writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
	const install = await run(['bun', 'install'], outputDir, 240_000);
	result.install = install.code === 0;
	if (!result.install) {
		result.error = tail(install.output);
		const noTexts: Record<string, string> = {};

		return noTexts;
	}
	const build = await run(
		[join(outputDir, 'node_modules/.bin/absolute'), 'build'],
		outputDir,
		240_000
	);
	result.build = build.code === 0;
	result.buildMs = build.ms;
	if (!result.build) {
		result.error = tail(build.output);
		const noTexts: Record<string, string> = {};

		return noTexts;
	}
	const texts = await serveAndCrawl(outputDir, plan.writes, result);
	result.devStartMs = await timeDevStart(
		[join(outputDir, 'node_modules/.bin/absolute'), 'dev'],
		outputDir
	);

	return texts;
};

/* The original under `next build && next start`, on the pages the
   converted app answered, measured the same way. */
const measureNext = async (
	exampleDir: string,
	nextDir: string,
	texts: Record<string, string>,
	version: string
) => {
	const side: NonNullable<ExampleResult['next']> = {};
	rmSync(nextDir, { force: true, recursive: true });
	cpSync(exampleDir, nextDir, {
		recursive: true,
		filter: (path) => !/\/(node_modules|\.next)(\/|$)/.test(path)
	});
	const pkgPath = join(nextDir, 'package.json');
	const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
	pkg.dependencies = { ...pkg.dependencies, next: version };
	// `next build` type-checks, and many examples pin a TypeScript too old to
	// parse today's @types: the original then fails for a reason that has
	// nothing to do with Next. A current TypeScript 5 changes no output (7 rejects old tsconfig options such as target ES5).
	if (pkg.devDependencies?.typescript) pkg.devDependencies.typescript = '^5';
	if (pkg.dependencies.typescript) pkg.dependencies.typescript = '^5';
	writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
	const install = await run(['bun', 'install'], nextDir, 240_000);
	side.install = install.code === 0;
	if (!side.install) {
		side.error = tail(install.output);

		return side;
	}
	const nextBin = join(nextDir, 'node_modules/.bin/next');
	const build = await run([nextBin, 'build'], nextDir, 600_000);
	side.build = build.code === 0;
	side.buildMs = build.ms;
	if (!side.build) {
		side.error = tail(build.output);

		return side;
	}
	port += 1;
	const serverLog = join(nextDir, '.corpus-server.log');
	rmSync(serverLog, { force: true });
	const server = Bun.spawn([nextBin, 'start', '-p', String(port)], {
		cwd: nextDir,
		env: {
			...process.env,
			NEXT_TELEMETRY_DISABLED: '1',
			NODE_ENV: 'production'
		},
		stderr: Bun.file(serverLog),
		stdout: Bun.file(serverLog)
	});
	const origin = `http://127.0.0.1:${port}`;
	if (await waitForServer(origin, server)) {
		const nextTexts = await provePages(origin, Object.keys(texts), side);
		side.textSimilarity = Object.fromEntries(
			Object.entries(texts).map(([path, text]) => [
				path,
				Math.round(textSimilarity(text, nextTexts[path] ?? '') * 100) /
					100
			])
		);
	} else
		side.error = tail(
			await Bun.file(serverLog)
				.text()
				.catch(() => '')
		);
	await stopServer(server);
	side.devStartMs = await timeDevStart(
		[nextBin, 'dev', '-p', String(port + 1)],
		nextDir
	);

	return side;
};

const runExample = async (name: string) => {
	const exampleDir = join(examplesDir, name);
	if (!existsSync(join(exampleDir, 'package.json'))) return;
	const hasPages =
		existsSync(join(exampleDir, 'pages')) ||
		existsSync(join(exampleDir, 'src/pages'));
	const hasApp =
		existsSync(join(exampleDir, 'app')) ||
		existsSync(join(exampleDir, 'src/app'));
	// NEXT_CORPUS_ROUTER=app runs the App Router examples instead.
	const router = process.env.NEXT_CORPUS_ROUTER === 'app' ? 'app' : 'pages';
	if (router === 'pages' ? !hasPages || hasApp : !hasApp) return;
	const result: ExampleResult = { name };
	results.push(result);
	try {
		const texts = await convertBuildAndServe(
			exampleDir,
			join(workDir, name),
			result
		);
		if (COMPARE && Object.keys(texts).length > 0)
			result.next = await measureNext(
				exampleDir,
				join(workDir, `${name}.next`),
				texts,
				COMPARE
			);
	} catch (error) {
		result.error = String(error instanceof Error ? error.stack : error)
			.split('\n')
			.slice(0, 6)
			.join('\n');
	}
	console.log(JSON.stringify(result));
	appendFileSync(
		join(workDir, 'results.jsonl'),
		`${JSON.stringify(result)}\n`
	);
};

/* Examples run one after another: each one installs, builds and serves on
   its own port, and running them together would starve the machine. */
const names = only.length > 0 ? only : readdirSync(examplesDir).sort();
await names.reduce(async (previous, name) => {
	await previous;
	await runExample(name);
}, Promise.resolve());

await closeBrowser();

const pagesOk = (result: ExampleResult) => {
	const pages = Object.values(result.pages ?? {});

	return (
		pages.length > 0 &&
		pages.every((status) => status >= 200 && status < 400) &&
		!result.ssrErrors
	);
};
const hydrates = (result: ExampleResult) =>
	Object.values(result.proof ?? {}).length > 0 &&
	Object.values(result.proof ?? {}).every(
		(page) => page.hydrationErrors.length === 0
	);
console.log(
	JSON.stringify({
		built: results.filter((result) => result.build).length,
		examples: results.length,
		hydrateClean: results.filter(hydrates).length,
		noManual: results.filter((result) => result.manual?.length === 0)
			.length,
		pagesRender: results.filter(pagesOk).length
	})
);
