import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPage } from '../../helpers/browser';
import { getAvailablePort } from '../../helpers/ports';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';

const repo = resolve(import.meta.dir, '../../..');
const aot = process.env.ABSOLUTE_TEST_AOT === '1';
const fixture = `
import { Elysia } from 'elysia';
import { defineHoles, defineI18n, i18nPlugin, isPrerendering, networking, prepare, revalidatePath } from '@absolutejs/absolute';
const { absolutejs } = await prepare();
const i18n = defineI18n({
 defaultLocale:'en', locales:['en','fr'], strategy:'negotiate',
 loaders:{fr:{hello:'Bonjour'}},messages:{hello:'Hello'}
});
let count = 0;
const page = (value, extra = {}) => new Response('<!doctype html><html><body>' + value + '</body></html>', {
 headers: { 'content-type': 'text/html; charset=utf-8', ...extra }
});
defineHoles('/partial', { greeting: ({ request }) => '<p>hello-' + request.headers.get('x-name') + '</p>' });
export const server = new Elysia()
 .use(absolutejs)
 .use(i18nPlugin(i18n))
 .get('/localized', ({ i18n }) => page(i18n.t('hello') + '-' + count))
 .get('/form', ({request}) => request.headers.get('accept')?.startsWith('application/vnd.absolute.')
   ? { count } : page('stored-' + count + '<form method="post"><button>Save</button></form>'))
 .post('/form', () => ({ count: ++count }))
 .post('/refresh', async () => ({ updated: await revalidatePath('/form') }))
 .get('/choice', ({query}) => page(query.tab + '-' + count))
 .get('/private', { beforeHandle: ({ request, redirect }) =>
  isPrerendering() || request.headers.get('x-user') ? undefined : redirect('/login')
 }, ({ request }) => page('member-' + (request.headers.get('x-user') ?? 'capture')))
 .get('/partial', () => page('shell', {'x-absolute-partial-holes':'greeting'}))
 .get('/dynamic/:id', ({params}) => page('live-' + params.id))
 .use(networking);
`;

const verify = async (root: string, file: string, localized: boolean) => {
	const dir = await mkdtemp(join(tmpdir(), 'compiled-page-launch-'));
	try {
		const binary = join(dir, file);
		await copyFile(join(root, 'out', file), binary);
		const port = await getAvailablePort();
		const proc = Bun.spawn(
			file.endsWith('.aot')
				? [process.execPath, '--aot-program-file', binary]
				: [binary],
			{
				cwd: dir,
				env: {
					...process.env,
					ABSOLUTE_SECRET: crypto.randomUUID(),
					ABSOLUTE_STATIC_DIRECTORY: '',
					NODE_ENV: 'production',
					PORT: String(port),
					TELEMETRY_OFF: '1',
					TEMP: dir,
					TMP: dir,
					TMPDIR: dir
				},
				stderr: 'inherit',
				stdout: 'inherit'
			}
		);
		const request = (path: string, init?: RequestInit) =>
			fetch(`http://127.0.0.1:${port}${path}`, {
				...init,
				signal: AbortSignal.timeout(10000)
			});
		try {
			const deadline = Date.now() + 30_000;
			while (true) {
				if (Date.now() > deadline || proc.exitCode !== null)
					throw Error('Launch failed');
				const ready = await request('/form', { method: 'HEAD' }).catch(
					() => undefined
				);
				if (ready) {
					expect(ready.status).toBe(200);
					expect(await ready.text()).toBe('');
					break;
				}
				await Bun.sleep(100);
			}
			const post = await request('/form', { method: 'POST' });
			expect(await post.json()).toEqual({ count: 1 });
			for (const kind of ['route', 'native-route', 'page']) {
				const data = await request('/form', {
					headers: {
						accept: `application/vnd.absolute.${kind}+json`
					}
				});
				expect(data.headers.get('content-type')).toContain(
					'application/json'
				);
				expect(await data.json()).toEqual({ count: 1 });
			}
			const stored = await request('/form');
			expect(await stored.text()).toContain('stored-0');
			if (localized) {
				const fr = await request('/localized', {
					headers: { 'accept-language': 'fr' }
				});
				expect(fr.headers.get('vary')).toContain('Accept-Language');
				expect(await fr.text()).toContain('Bonjour-0');
				expect(await (await request('/localized')).text()).toContain(
					'Hello-0'
				);
				expect((await request('/_locale/fr/localized')).status).toBe(
					404
				);

				return;
			}
			const etag = stored.headers.get('etag');
			if (!etag) throw Error('Missing page validator');
			expect(
				(await request('/form', { headers: { 'if-none-match': etag } }))
					.status
			).toBe(304);
			expect(
				await (
					await request('/form', {
						headers: { cookie: 'absolute_action=pending' }
					})
				).text()
			).toContain('stored-1');
			if (process.platform !== 'win32')
				expect(
					await (await request('/choice?tab=alpha')).text()
				).toContain('alpha-0');
			expect(await (await request('/choice?tab=other')).text()).toContain(
				'other-1'
			);
			expect(
				await (await request('/refresh', { method: 'POST' })).json()
			).toEqual({ updated: true });
			expect(await (await request('/form')).text()).toContain('stored-1');
			// Age the page without relying on how long native compilation took.
			const timestamps = Array.from(
				new Bun.Glob(
					'absolutejs-compiled-runtime-*/_prerendered/form.meta'
				).scanSync({ absolute: true, cwd: dir })
			);
			const [timestamp] = timestamps;
			if (!timestamp) throw Error('Missing captured timestamp');
			expect(
				await (await request('/form', { method: 'POST' })).json()
			).toEqual({ count: 2 });
			await writeFile(timestamp, '1');
			expect(await (await request('/form')).text()).toContain('stored-1');
			for (let i = 0; i < 100; i++) {
				if (
					(await (await request('/form')).text()).includes('stored-2')
				)
					break;
				await Bun.sleep(30);
			}
			expect(await (await request('/form')).text()).toContain('stored-2');
			for (const name of [
				'form.html',
				'private.guarded',
				'partial.holes'
			]) {
				expect((await request(`/_prerendered/${name}`)).status).toBe(
					404
				);
			}
			const browser = await openPage(`http://127.0.0.1:${port}/form`, {
				javaScriptEnabled: false
			});
			try {
				const [submission] = await Promise.all([
					browser.page.waitForResponse(
						(response) => response.request().method() === 'POST'
					),
					browser.page.getByRole('button', { name: 'Save' }).click()
				]);
				expect(await submission.json()).toEqual({ count: 3 });
			} finally {
				await browser.close();
			}
			const denied = await request('/private', { redirect: 'manual' });
			expect(denied.status).toBe(302);
			expect(denied.headers.get('location')).toBe('/login');
			const allowed = await request('/private', {
				headers: { 'x-user': 'visitor' }
			});
			expect(allowed.headers.get('cache-control')).toContain('private');
			expect(await allowed.text()).toContain('member-capture');
			for (const name of ['first', 'second']) {
				const partial = await request('/partial', {
					headers: { 'x-name': name }
				});
				expect(
					partial.headers.get('x-absolute-partial-prerender')
				).toBe('shell');
				expect(await partial.text()).toContain(`hello-${name}`);
			}
			expect(await (await request('/dynamic/42')).text()).toContain(
				'live-42'
			);
		} finally {
			proc.kill();
			await proc.exited;
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
};

test.each([false, true])(
	'compiled pages use production handlers (localized: %s)',
	async (localized) => {
		await ensureDistBuild();
		const root = await mkdtemp(join(tmpdir(), 'absolute-page-dispatch-'));
		try {
			await symlink(
				join(repo, 'node_modules'),
				join(root, 'node_modules'),
				'junction'
			);
			await writeFile(
				join(root, 'package.json'),
				'{"name":"compiled-pages","type":"module"}'
			);
			await writeFile(
				join(root, 'absolute.config.ts'),
				`export default {
				buildDirectory: './out',
				compile: { elysiaAot: true },
				i18n: { defaultLocale:'en', locales:['en','fr'], strategy:'negotiate' },
				static: {
					cache:true, revalidate:3600, locales:${localized},
					routes:['/form','/private','/partial','/localized',...(process.platform==='win32'?[]:['/choice?tab=alpha'])]
				}
			};`
			);
			await writeFile(join(root, 'server.ts'), fixture);
			const compile = Bun.spawn(
				[
					process.execPath,
					join(repo, 'dist/cli/index.js'),
					'compile',
					'server.ts',
					'--config',
					'absolute.config.ts',
					'--outdir',
					'out',
					'--outfile',
					'out/site',
					aot ? '--aot' : '--jit'
				],
				{
					cwd: root,
					env: { ...process.env, TELEMETRY_OFF: '1' },
					stderr: 'inherit',
					stdout: 'inherit'
				}
			);
			expect(await compile.exited).toBe(0);
			for (const name of [
				'form.html',
				'private.guarded',
				'partial.holes'
			])
				expect(
					await Bun.file(
						join(root, 'out/_prerendered', name)
					).exists()
				).toBe(true);
			await verify(root, 'site', localized);
			if (aot) await verify(root, 'site.aot', localized);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
	600000
);
