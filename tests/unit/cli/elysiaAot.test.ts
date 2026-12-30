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
