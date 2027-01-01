import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureElysiaRoutes } from '../../../src/cli/elysiaAot';

test('route capture replays a matching handler and compiles a changed hook list live', async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-elysia-'));
	try {
		await symlink(
			resolve(import.meta.dir, '../../../node_modules'),
			join(root, 'node_modules'),
			'junction'
		);
		const entry = join(root, 'server.ts');
		await writeFile(
			entry,
			`
import { Elysia } from 'elysia';
const app = new Elysia();
if (process.env.CHANGE === 'yes') app.onBeforeHandle(() => 'live');
export default app.get('/test', ({request}) => new Response(request.method));
`
		);
		await captureElysiaRoutes({ entry, env: { CHANGE: 'no' } });
		const manifest = join(root, '_elysia/_route_manifest.mjs');
		expect(await readFile(manifest, 'utf8')).toContain('/test');
		const probe = join(root, 'probe.ts');
		await writeFile(
			probe,
			`
import './_elysia/_route_manifest.mjs';
import { Compiled } from 'elysia';
const lookup = Compiled.getHandler;
let found = false;
Compiled.getHandler = (...args) => {
	const value = lookup.apply(Compiled,args);
	if (args[2]==='/test' && value) found=true;
	return value;
};
const {default:app}=await import('./server');
const response=await app.handle(new Request('http://localhost/test'));
console.log(JSON.stringify([found,response.status,await response.text()]));
`
		);
		for (const change of ['no', 'yes']) {
			const result = Bun.spawnSync([process.execPath, probe], {
				cwd: root,
				env: { ...process.env, CHANGE: change, NODE_ENV: 'production' }
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout.toString().trim()).toBe(
				JSON.stringify([true, 200, change === 'no' ? 'GET' : 'live'])
			);
			expect(
				result.stderr.toString().includes('compiled at runtime')
			).toBe(change === 'yes');
		}
		await writeFile(entry, 'process.exit(0);');
		await expect(captureElysiaRoutes({ entry, env: {} })).rejects.toThrow(
			'route capture failed'
		);
		expect(await Bun.file(manifest).exists()).toBe(false);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('implicit prerendering keeps captured handlers with zero or more pages', async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-implicit-'));
	try {
		await symlink(
			resolve(import.meta.dir, '../../../node_modules'),
			join(root, 'node_modules'),
			'junction'
		);
		const entry = join(root, 'server.ts');
		const config = join(root, 'absolute.config.ts');
		await writeFile(config, 'export default {};');
		await writeFile(join(root, 'manifest.json'), '{}');
		await writeFile(
			entry,
			`
import { Elysia } from 'elysia';
import { prepare } from ${JSON.stringify(resolve(import.meta.dir, '../../../src/core/prepare.ts'))};
const { absolutejs } = await prepare(${JSON.stringify(config)});
const live = new Elysia().use(absolutejs);
if(process.env.LIVE_GUARD==='yes') live.onBeforeHandle(()=> new Response('late',{status:403}));
export default live
    .get('/page', () => 'live')
	.post('/page', () => 'posted')
	.get('/dynamic/:id', ({ params }) => params.id)
	.get('/private', { beforeHandle: () => new Response('denied', { status: 403 }) }, () => 'secret');
`
		);
		const env: Record<string, string> = { ABSOLUTE_BUILD_DIR: root };
		await captureElysiaRoutes({ entry, env });
		const manifest = await readFile(
			join(root, '_elysia/_route_manifest.mjs'),
			'utf8'
		);
		expect(manifest).toContain('/dynamic/:id');
		expect(manifest).toContain('/private');
		const probe = join(root, 'probe.ts');
		await writeFile(
			probe,
			`
import './_elysia/_route_manifest.mjs';
import app from './server';
globalThis.__absoluteLiveApp=app;
const replies = [];
for (const [method, path] of [['GET','/page'], ['POST','/page'], ['GET','/dynamic/42'], ['GET','/private']]) {
	const res = await app.handle(new Request('http://localhost' + path, { method }));
	replies.push([res.status, await res.text()]);
}
console.log(JSON.stringify(replies));
process.exit(0);
`
		);
		for (const page of ['live', 'cached', 'guarded']) {
			if (page === 'cached')
				await Bun.write(join(root, '_prerendered/page.html'), page);
			const guarded = page === 'guarded';
			const result = Bun.spawnSync([process.execPath, probe], {
				cwd: root,
				env: {
					...process.env,
					...env,
					ABSOLUTE_COMPILED_RUNTIME: '1',
					ABSOLUTE_ELYSIA_AOT: '1',
					LIVE_GUARD: guarded ? 'yes' : 'no',
					NODE_ENV: 'production'
				}
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout.toString()).toContain(
				JSON.stringify(
					guarded
						? Array.from({ length: 4 }, () => [403, 'late'])
						: [
								[200, page],
								[200, 'posted'],
								[200, '42'],
								[403, 'denied']
							]
				)
			);
			expect(
				result.stderr.toString().includes('compiled at runtime')
			).toBe(guarded);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}, 30000);
