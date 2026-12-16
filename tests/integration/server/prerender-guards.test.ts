import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { linkNodeModules } from '../../helpers/fileRoutesFixture';

/* Guards before a pre-rendered page (core/guardProbe.ts).
 *
 * The pre-renderer is an anonymous visitor, so a guarded route used to be
 * refused at capture and rendered on every request instead. Now a guard that
 * lets the capture through (a file route's guards do it themselves; a
 * hand-written one asks `isPrerendering()`) gets its page stored, marked
 * guarded, and every visitor runs the guards before the stored page is
 * sent. What the assertions separate:
 *
 * - served from disk, not rendered: the stored page says who it was rendered
 *   for, and says "nobody" even to a signed-in visitor;
 * - guarded: an anonymous visitor gets the guard's own redirect;
 * - only where needed: an unguarded page carries no marker and no private
 *   cache policy. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');
const PORT = 4538;

const reactDocument = (body: string) => `<html lang="en">
			<head>
				<title>Guards</title>
			</head>
			<body>
				${body}
			</body>
		</html>`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';

export default defineConfig({
	buildDirectory: './build',
	fileRoutes: { output: './routes.gen.ts' },
	reactDirectory: './react',
	static: { routes: ['/members', '/open', '/hand', '/blocked'] }
});
`,
	'package.json': `{ "name": "prerender-guards-app", "private": true, "type": "module" }
`,
	/* A partial page behind a folder guard, its hole declared beside it so
	 * the hole is filled without the page rendering. */
	'react/routes/members/index.server.ts': `import type { FileRouteContext } from '@absolutejs/absolute';

const sessionOf = (request: Request) =>
	request.headers.get('cookie')?.match(/session=(\\w+)/)?.[1];

export const holes = {
	greet: ({ request }: { request: Request }) =>
		\`<p>hello \${sessionOf(request) ?? 'stranger'}</p>\`
};
`,
	'react/routes/members/index.tsx': `import { StreamSlot } from '@absolutejs/absolute/react/components';

export default function Members() {
	return (
		${reactDocument('<p>MEMBERS_SHELL</p><StreamSlot dynamic id="greet" fallbackHtml="<p>greet loading</p>" />')}
	);
}
`,
	'react/routes/members/layout.server.ts': `import type { FileRouteContext } from '@absolutejs/absolute';

export const beforeHandle = ({ request, redirect }: FileRouteContext) =>
	request.headers.get('cookie')?.includes('session=')
		? undefined
		: redirect('/login');
`,
	'react/routes/open.tsx': `export default function Open() {
	return (
		${reactDocument('<p>OPEN_PAGE</p>')}
	);
}
`,
	'server.ts': `import { Elysia } from 'elysia';
import {
	fileRoutes,
	isPrerendering,
	networking,
	prepare
} from '@absolutejs/absolute';
import { routeTree } from './routes.gen';

const { absolutejs, manifest } = await prepare();

const sessionOf = (request: Request) =>
	request.headers.get('cookie')?.match(/session=(\\w+)/)?.[1];

const page = (body: string) =>
	new Response(\`<!doctype html><html><head><title>t</title></head><body>\${body}</body></html>\`, {
		headers: { 'content-type': 'text/html; charset=utf-8' }
	});

export const server = new Elysia()
	.use(absolutejs)
	.use(fileRoutes(routeTree, manifest))
	// A hand-written guard that lets the capture through.
	.get(
		'/hand',
		{
			beforeHandle: ({ redirect, request }) =>
				isPrerendering() || sessionOf(request)
					? undefined
					: redirect('/login')
		},
		({ request }) =>
			page(\`<p>HAND_STORED</p><p id="for">\${sessionOf(request) ?? 'nobody'}</p>\`)
	)
	// One that does not: refused at capture, so rendered per request.
	.get(
		'/blocked',
		{
			beforeHandle: ({ redirect, request }) =>
				sessionOf(request) ? undefined : redirect('/login')
		},
		() => page('<p>BLOCKED</p>')
	)
	.use(networking);
`
};

let root = '';
let log = '';
let server: ReturnType<typeof Bun.spawn> | undefined;
const base = `http://localhost:${PORT}`;
const stored = (name: string) => join(root, 'build', '_prerendered', name);

const readLog = async (stream: ReadableStream<Uint8Array>) => {
	const decoder = new TextDecoder();
	for await (const chunk of stream) log += decoder.decode(chunk);
};

beforeAll(async () => {
	await ensureDistBuild();
	root = await mkdtemp(join(tmpdir(), 'absolute-prerender-guards-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
	server = Bun.spawn(['bun', CLI_ENTRY, 'start', 'server.ts'], {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: 'production',
			PORT: String(PORT),
			TELEMETRY_OFF: '1'
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	if (server.stdout instanceof ReadableStream) void readLog(server.stdout);
	if (server.stderr instanceof ReadableStream) void readLog(server.stderr);
	let exited = false;
	void server.exited.then(() => {
		exited = true;
	});
	for (let attempt = 0; attempt < 480 && !exited; attempt += 1) {
		const up = await fetch(`${base}/open`, {
			signal: AbortSignal.timeout(5_000)
		})
			.then((response) => response.status === 200)
			.catch(() => false);
		if (up) return;
		await Bun.sleep(250);
	}
	throw new Error(`the production server did not start:\n${log}`);
}, 600_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	if (root) await rm(root, { force: true, recursive: true });
});

const get = (path: string, session?: string) =>
	fetch(`${base}${path}`, {
		headers: session ? { cookie: `session=${session}` } : {},
		redirect: 'manual'
	});

describe('guards before a pre-rendered page', () => {
	test('guarded pages are stored and marked; others are not', () => {
		expect(existsSync(stored('members.html'))).toBe(true);
		expect(existsSync(stored('members.guarded'))).toBe(true);
		expect(existsSync(stored('hand.html'))).toBe(true);
		expect(existsSync(stored('hand.guarded'))).toBe(true);
		expect(existsSync(stored('open.html'))).toBe(true);
		expect(existsSync(stored('open.guarded'))).toBe(false);
		expect(existsSync(stored('blocked.html'))).toBe(false);
	});

	test('a guard that refuses the capture is named, with the fix', () => {
		expect(log).toContain('Could not pre-render /blocked');
		expect(log).toContain('isPrerendering()');
	});

	test("a file route's folder guard runs before its partial shell", async () => {
		const anonymous = await get('/members');
		expect(anonymous.status).toBe(302);
		expect(anonymous.headers.get('location')).toBe('/login');

		const member = await get('/members', 'ada');
		const html = await member.text();
		expect(member.status).toBe(200);
		expect(member.headers.get('x-absolute-partial-prerender')).toBe(
			'shell'
		);
		expect(member.headers.get('cache-control')).toBe('private, no-cache');
		expect(html).toContain('MEMBERS_SHELL');
		expect(html).toContain('hello ada');
	});

	test('a hand-written guard runs before its stored page', async () => {
		const anonymous = await get('/hand');
		expect(anonymous.status).toBe(302);
		expect(anonymous.headers.get('location')).toBe('/login');

		const member = await get('/hand', 'ada');
		const html = await member.text();
		expect(member.status).toBe(200);
		expect(member.headers.get('cache-control')).toBe('private, no-cache');
		// The stored copy, rendered for the pre-renderer: not this visitor.
		expect(html).toContain('HAND_STORED');
		expect(html).toContain('<p id="for">nobody</p>');
	});

	test('an unguarded page is served as before', async () => {
		const open = await get('/open');
		expect(open.status).toBe(200);
		expect(open.headers.get('cache-control')).toBeNull();
		expect(await open.text()).toContain('OPEN_PAGE');
	});

	test('a refused route still renders, guards and all, per request', async () => {
		expect((await get('/blocked')).status).toBe(302);
		const member = await get('/blocked', 'ada');
		expect(member.status).toBe(200);
		expect(await member.text()).toContain('BLOCKED');
	});
});
