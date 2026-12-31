import { expect, test } from 'bun:test';
import {
	mkdtemp,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Elysia } from 'elysia';
import { captureElysiaRoutes } from '../../../src/cli/elysiaAot';
import { captureRegistrationGraph } from '../../../src/cli/elysiaGraph';
import { recordRouteSource } from '../../../src/core/routeSources';

test('capture preserves plugin and middleware order without another application load', async () => {
	const root = await mkdtemp(join(tmpdir(), 'abs-graph-'));
	try {
		await symlink(
			resolve(import.meta.dir, '../../../node_modules'),
			join(root, 'node_modules'),
			'junction'
		);
		const entry = join(root, 'app.ts');
		await writeFile(
			entry,
			`
 import { Elysia } from 'elysia';
 import { appendFileSync } from 'node:fs';
 appendFileSync(import.meta.dir + '/loads','1');
 const calls=[];
 const mark=name=>()=>{calls.push(name)};
 const plugin=new Elysia({name:'privateName',prefix:'/prefix',seed:'privateSeed'})
   .onBeforeHandle(mark('plugin'))
   .get('/items/:id',{beforeHandle:mark('local')},()=>calls.join(','));
 export default new Elysia()
   .onBeforeHandle(mark('first'))
   .onBeforeHandle(mark('second'))
   .use(plugin)
   .post('/prefix/items/:id',()=> 'posted');
 `
		);
		const graph = await captureElysiaRoutes({ entry, env: {} });
		expect(await readFile(join(root, 'loads'), 'utf8')).toBe('1');
		expect(await captureElysiaRoutes({ entry, env: {} })).toEqual(graph);
		expect(await readFile(join(root, 'loads'), 'utf8')).toBe('11');
		expect(await readdir(join(root, '_elysia'))).toEqual([
			'_route_manifest.mjs'
		]);
		expect(JSON.stringify(graph)).not.toContain('private');
		expect(graph.kind).toBe('captured');
		if (graph.kind !== 'captured') throw Error('missing graph');
		expect(graph.owners).toEqual(['root', 'plugin']);
		expect(graph.registrations).toEqual([
			{
				application: 2,
				inherited: 1,
				kind: 'route',
				local: 3,
				method: 'GET',
				owner: 1,
				path: '/prefix/items/:id'
			},
			{
				application: 1,
				inherited: null,
				kind: 'route',
				local: null,
				method: 'POST',
				owner: 0,
				path: '/prefix/items/:id'
			}
		]);
		expect(graph.blocks).toEqual(
			[null, 0, null, null].map((parent, handler) => ({
				hooks: [{ handler, phase: 'beforeHandle' }],
				kind: 'hooks',
				parent,
				scope: handler === 3 ? 'route' : 'local'
			}))
		);
		const probe = join(root, 'probe.ts');
		await writeFile(
			probe,
			`
 import './_elysia/_route_manifest.mjs';
 import app from './app';
 for (const method of ['GET','POST']) {
   const res=await app.handle(new Request('http://localhost/prefix/items/42',{method}));
   console.log(await res.text());
 }
 `
		);
		const result = Bun.spawnSync([process.execPath, probe], {
			cwd: root,
			env: { ...process.env, NODE_ENV: 'production' }
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString().trim()).toBe(
			'first,second,plugin,local\nposted'
		);
		expect(result.stderr.toString()).not.toContain('compiled at runtime');
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
test('file handler identity survives prefixes and equal paths remain separate registrations', () => {
	const handler = () => 'page';
	recordRouteSource(handler, {
		kind: 'file',
		location: 'react/routes/page.tsx'
	});
	const app = new Elysia()
		.use(new Elysia({ prefix: '/site' }).get('/page', handler))
		.get('/site/page', () => 'override');
	const graph = captureRegistrationGraph(app);
	if (graph.kind !== 'captured') throw Error('missing graph');
	expect(graph.registrations).toHaveLength(2);
	expect(graph.registrations[0]).toMatchObject({
		file: 'module:react/routes/page.tsx',
		path: '/site/page'
	});
	expect(graph.registrations[1]).not.toHaveProperty('file');
});
test('unknown shapes remain opaque and hook getters are never evaluated', () => {
	let reads = 0;
	const hook: Record<string, unknown> = {
		get beforeHandle() {
			reads++;

			return () => {};
		}
	};
	const graph = captureRegistrationGraph({
		'~routes': [{}, ['GET', '/', null, {}, hook, undefined]]
	});
	expect(graph).toMatchObject({
		blocks: [{ kind: 'opaque' }],
		registrations: [{ kind: 'opaque' }, { kind: 'route', local: 0 }]
	});
	expect(reads).toBe(0);
	expect(captureRegistrationGraph({})).toEqual({ kind: 'opaque' });
});

test('nested plugin chains retain scope, order and shared middleware identity', () => {
	const shared = () => undefined;
	const child = new Elysia().get('/nested', () => 'ok');
	const plugin = new Elysia().onBeforeHandle('plugin', shared).use(child);
	const app = new Elysia().onBeforeHandle('global', shared).use(plugin);
	const graph = captureRegistrationGraph(app);
	if (graph.kind !== 'captured') throw Error('missing graph');
	expect(graph.blocks).toEqual([
		{
			hooks: [{ handler: 0, phase: 'beforeHandle' }],
			kind: 'hooks',
			parent: null,
			scope: 'global'
		},
		{
			hooks: [{ handler: 0, phase: 'beforeHandle' }],
			kind: 'hooks',
			parent: null,
			scope: 'plugin'
		},
		{ inner: 1, kind: 'combine', outer: 0 }
	]);
	expect(graph.registrations[0]).toMatchObject({
		inherited: 2,
		path: '/nested'
	});
});
