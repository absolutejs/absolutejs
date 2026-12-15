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
if (!examplesDir || !workDir || !tarball) throw new Error('usage: run.ts <examples dir> <work dir> <framework .tgz> [name…]');

/* Output goes to files, not pipes: a grandchild that keeps a pipe open
   would leave a read waiting forever. */
const run = async (command: string[], cwd: string, timeoutMs: number) => {
	const log = join(cwd, '.corpus-command.log');
	const child = Bun.spawn(command, { cwd, env: { ...process.env, NODE_ENV: 'production' }, stderr: Bun.file(log), stdout: Bun.file(log) });
	const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
	const code = await child.exited;
	clearTimeout(timer);

	return { code, output: await Bun.file(log).text().catch(() => '') };
};

const tail = (text: string, lines = 12) => text.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-lines).join('\n');

const crawl = async (origin: string, start: string[]) => {
	const seen = new Map<string, number>();
	const queue = [...start];
	while (queue.length > 0 && seen.size < 30) {
		const path = queue.shift() ?? '/';
		if (seen.has(path)) continue;
		const response = await fetch(`${origin}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
		seen.set(path, response?.status ?? 0);
		if (!response || !(response.headers.get('content-type') ?? '').includes('text/html')) continue;
		const html = await response.text().catch(() => '');
		for (const match of html.matchAll(/href="(\/[^"#?]*)/g)) {
			const href = match[1] ?? '';
			if (!href.startsWith('/_') && !/\.[a-z0-9]+$/i.test(href) && !href.startsWith('/api/') && !seen.has(href)) queue.push(href);
		}
	}

	return Object.fromEntries(seen);
};

let port = 47600;
const results: Record<string, unknown>[] = [];
const names = only.length > 0 ? only : readdirSync(examplesDir).sort();
for (const name of names) {
	const from = join(examplesDir, name);
	if (!existsSync(join(from, 'package.json'))) continue;
	const hasPages = existsSync(join(from, 'pages')) || existsSync(join(from, 'src/pages'));
	const hasApp = existsSync(join(from, 'app')) || existsSync(join(from, 'src/app'));
	// NEXT_CORPUS_ROUTER=app runs the App Router examples instead.
	const router = process.env.NEXT_CORPUS_ROUTER === 'app' ? 'app' : 'pages';
	if (router === 'pages' ? !hasPages || hasApp : !hasApp) continue;
	const to = join(workDir, name);
	const result: Record<string, unknown> = { name };
	results.push(result);
	try {
		const plan = convertExample(from, to);
		result.manual = plan.findings.filter((finding) => finding.severity === 'manual').map((finding) => `${finding.file}: ${finding.message}`);
		const pkgPath = join(to, 'package.json');
		const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
		pkg.dependencies['@absolutejs/absolute'] = `file:${tarball}`;
		writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
		const install = await run(['bun', 'install'], to, 240_000);
		result.install = install.code === 0;
		if (!result.install) {
			result.error = tail(install.output);
			console.log(JSON.stringify(result));
			continue;
		}
		const build = await run([join(to, 'node_modules/.bin/absolute'), 'build'], to, 240_000);
		result.build = build.code === 0;
		if (!result.build) {
			result.error = tail(build.output);
			console.log(JSON.stringify(result));
			continue;
		}
		port += 1;
		const serverLog = join(to, '.corpus-server.log');
		const server = Bun.spawn([join(to, 'node_modules/.bin/absolute'), 'start'], { cwd: to, env: { ...process.env, PORT: String(port) }, stderr: Bun.file(serverLog), stdout: Bun.file(serverLog) });
		const origin = `http://127.0.0.1:${port}`;
		let up = false;
		// Stop waiting once the server has exited (a missing setting, a crash).
		for (let attempt = 0; attempt < 120 && !up && server.exitCode === null; attempt += 1) {
			up = await fetch(origin, { signal: AbortSignal.timeout(5_000) }).then(() => true, () => false);
			if (!up) await Bun.sleep(500);
		}
		const staticRoutes = Object.keys(plan.writes)
			.filter((path) => /\/routes\/.*\.[jt]sx$/.test(`/${path}`) && !/\/(layout|error|not-found)\.[jt]sx$/.test(path) && !path.includes('[') && !/(^|\/)_/.test(path) && !/\.(test|spec|stories)\.[jt]sx$/.test(path))
			.map((path) => `/${path.replace(/^(src\/)?routes\//, '').replace(/\.[jt]sx$/, '').replace(/(^|\/)index$/, '')}`.replace(/\/$/, '') || '/');
		result.pages = up ? await crawl(origin, ['/', ...staticRoutes]) : {};
		server.kill('SIGKILL');
		await Promise.race([server.exited, Bun.sleep(5_000)]);
		// `absolute start` runs the server as its own child: stop that too.
		Bun.spawnSync(['pkill', '-9', '-f', `${to}/build/`]);
		const log = await Bun.file(serverLog).text().catch(() => '');
		const errors = [...log.replace(/\x1b\[[0-9;]*m/g, '').matchAll(/\[SSR\][^\n]*\n[^\n]*\n?[^\n]*/g)].map((match) => match[0]).slice(0, 3);
		if (!up) result.error = tail(log);
		if (errors.length > 0) result.ssrErrors = errors;
	} catch (error) {
		result.error = String(error instanceof Error ? error.stack : error).split('\n').slice(0, 6).join('\n');
	}
	console.log(JSON.stringify(result));
}

const pagesOk = (result: Record<string, unknown>) => {
	const pages = Object.values((result.pages ?? {}) as Record<string, number>);

	return pages.length > 0 && pages.every((status) => status >= 200 && status < 400) && !result.ssrErrors;
};
console.log(JSON.stringify({
	built: results.filter((result) => result.build).length,
	examples: results.length,
	noManual: results.filter((result) => (result.manual as unknown[] | undefined)?.length === 0).length,
	pagesRender: results.filter(pagesOk).length
}));
