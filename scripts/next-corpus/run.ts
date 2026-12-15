/* The corpus acceptance run (docs/NEXTJS_MIGRATION_PLAN.md, "How we know
 * it works"): convert each example, install it against a packed build of
 * this checkout, build it, start it, and crawl it from `/`.
 *
 *   bun scripts/next-corpus/run.ts <examples dir> <work dir> <framework .tgz> [name…]
 *
 * Prints one JSON line per example and a summary. Pages Router examples
 * only (an `app/` directory is skipped until the App Router conversion). */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertExample } from './convert';

const [examplesDir, workDir, tarball, ...only] = process.argv.slice(2);
if (!examplesDir || !workDir || !tarball)
	throw new Error(
		'usage: run.ts <examples dir> <work dir> <framework .tgz> [name…]'
	);

/* Output goes to files, not pipes: a grandchild that keeps a pipe open
   would leave a read waiting forever. */
const run = async (command: string[], cwd: string, timeoutMs: number) => {
	const log = join(cwd, '.corpus-command.log');
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, NODE_ENV: 'production' },
		stderr: Bun.file(log),
		stdout: Bun.file(log)
	});
	const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
	const code = await child.exited;
	clearTimeout(timer);

	return {
		code,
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
const waitForServer = async (
	origin: string,
	server: Bun.Subprocess,
	attempt = 0
): Promise<boolean> => {
	if (attempt >= SERVER_WAIT_ATTEMPTS || server.exitCode !== null)
		return false;
	const isUp = await fetch(origin, {
		signal: AbortSignal.timeout(5_000)
	}).then(
		() => true,
		() => false
	);
	if (isUp) return true;
	await Bun.sleep(500);

	return waitForServer(origin, server, attempt + 1);
};

type ExampleResult = {
	build?: boolean;
	error?: string;
	install?: boolean;
	manual?: string[];
	name: string;
	pages?: Record<string, number>;
	ssrErrors?: string[];
};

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

const serveAndCrawl = async (
	outputDir: string,
	writes: Record<string, string>,
	result: ExampleResult
) => {
	port += 1;
	const serverLog = join(outputDir, '.corpus-server.log');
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
	server.kill('SIGKILL');
	await Promise.race([server.exited, Bun.sleep(5_000)]);
	// `absolute start` runs the server as its own child: stop that too.
	Bun.spawnSync(['pkill', '-9', '-f', `${outputDir}/build/`]);
	const log = await Bun.file(serverLog)
		.text()
		.catch(() => '');
	const errors = [
		...Bun.stripANSI(log).matchAll(/\[SSR\][^\n]*\n[^\n]*\n?[^\n]*/g)
	]
		.map((match) => match[0])
		.slice(0, 3);
	if (!isUp) result.error = tail(log);
	if (errors.length > 0) result.ssrErrors = errors;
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

		return;
	}
	const build = await run(
		[join(outputDir, 'node_modules/.bin/absolute'), 'build'],
		outputDir,
		240_000
	);
	result.build = build.code === 0;
	if (!result.build) {
		result.error = tail(build.output);

		return;
	}
	await serveAndCrawl(outputDir, plan.writes, result);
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
		await convertBuildAndServe(exampleDir, join(workDir, name), result);
	} catch (error) {
		result.error = String(error instanceof Error ? error.stack : error)
			.split('\n')
			.slice(0, 6)
			.join('\n');
	}
	console.log(JSON.stringify(result));
};

/* Examples run one after another: each one installs, builds and serves on
   its own port, and running them together would starve the machine. */
const names = only.length > 0 ? only : readdirSync(examplesDir).sort();
await names.reduce(async (previous, name) => {
	await previous;
	await runExample(name);
}, Promise.resolve());

const pagesOk = (result: ExampleResult) => {
	const pages = Object.values(result.pages ?? {});

	return (
		pages.length > 0 &&
		pages.every((status) => status >= 200 && status < 400) &&
		!result.ssrErrors
	);
};
console.log(
	JSON.stringify({
		built: results.filter((result) => result.build).length,
		examples: results.length,
		noManual: results.filter((result) => result.manual?.length === 0)
			.length,
		pagesRender: results.filter(pagesOk).length
	})
);
