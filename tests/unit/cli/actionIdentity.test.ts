import { expect, test } from 'bun:test';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { syncFileRoutes } from '../../../src/build/fileRoutes';
import { captureElysiaRoutes } from '../../../src/cli/elysiaAot';
import { compilerRouteRegistry } from '../../../src/cli/compilerRouteRegistry';

test('generated POST identities survive a prefix, optional segments and shared handlers', async () => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-actions-'));
	try {
		await symlink(
			resolve(import.meta.dir, '../../../node_modules'),
			join(root, 'node_modules'),
			'junction'
		);
		await Bun.write(
			join(root, 'react/routes/shop/[[id]].tsx'),
			'export default function Page(){return null}'
		);
		await Bun.write(
			join(root, 'react/routes/shop/[[id]].server.ts'),
			`
 import { defineAction } from '@absolutejs/absolute';
 import { t } from 'elysia';
 const handle=()=>({ok:true});
 export const action=defineAction(t.Object({}),handle);
 export const actions={publish:defineAction(t.Object({}),handle)};
 `
		);
		const scan = syncFileRoutes(
			{
				fileRoutes: { output: 'routes.gen.ts' },
				reactDirectory: 'react'
			},
			root
		);
		if (!scan) throw Error('No file routes');
		expect(scan.problems).toEqual([]);
		expect(scan.graph.actions).toHaveLength(4);
		const entry = join(root, 'server.ts');
		await Bun.write(
			entry,
			`
 import { Elysia } from 'elysia';
 import { routeActions } from './routes.gen';
 import { action } from './react/routes/shop/[[id]].server';
 const app=new Elysia({prefix:'/api'});
 if(process.env.MOUNT!=='no') app.use(routeActions);
 if(process.env.CONFLICT==='yes') app.post('/shop',action.handler);
 export default app;
 `
		);
		const read = async (env: Record<string, string>) =>
			compilerRouteRegistry(
				scan.graph,
				await captureElysiaRoutes({ entry, env })
			);
		const registry = await read({});
		expect(registry.actions.map((item) => item.status)).toEqual([
			'matched',
			'matched',
			'matched',
			'matched'
		]);
		expect(registry.actions.flatMap((item) => item.registrations)).toEqual([
			0, 1, 2, 3
		]);
		const conflict = await read({ CONFLICT: 'yes' });
		expect(conflict.actions[0]?.status).toBe('ambiguous');
		const unrelated = await read({ CONFLICT: 'yes', MOUNT: 'no' });
		expect(unrelated.actions[0]?.status).toBe('unverified');
		expect(unrelated.actions[1]?.status).toBe('missing');
	} finally {
		syncFileRoutes({});
		await rm(root, { force: true, recursive: true });
	}
}, 30000);
