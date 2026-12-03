import { expect, test } from 'bun:test';
import { openPage } from '../../helpers/browser';
import {
	vueRouteStyleText,
	type VueRouteStyleData
} from '../../../src/vue/routeStyles';

test('route styles activate before navigation, retain CSSOM edits and CSP nonce, and do not parse unvisited CSS', async () => {
	const data: VueRouteStyleData = {
		blocks: [
			'.a { color: rgb(1, 2, 3) }',
			'.b { color: rgb(4, 5, 6) }',
			'@media (max-width: 600px) { .b { padding: 7px } }',
			'.unused { color: purple }'
		],
		routes: [
			{ blocks: [0], path: '/a' },
			{ blocks: [1, 2], path: '/b' },
			{ blocks: [3], path: '/unused' }
		],
		version: 1
	};
	const build = await Bun.build({
		entrypoints: ['fixture'],
		plugins: [
			{
				name: 'fixture',
				setup(builder) {
					builder.onResolve({ filter: /^fixture$/ }, () => ({
						namespace: 'fixture',
						path: 'entry'
					}));
					builder.onLoad(
						{ filter: /.*/, namespace: 'fixture' },
						() => ({
							contents: `
import {createRouter, createWebHistory} from 'vue-router';
import {installVueRouteStyles} from './src/vue/routeStyles';
const router=createRouter({history:createWebHistory(),routes:['a','b','unused','custom'].map(p=>({path:'/'+p,component:{}}))});
installVueRouteStyles(router);
router.afterEach(to=>{document.querySelector('main').className=to.path.slice(1);document.querySelector('main').textContent=to.path;});
window.go=(path)=>router.push(path);router.push('/a').then(()=>window.ready=true);
`,
							loader: 'js',
							resolveDir: process.cwd()
						})
					);
				}
			}
		],
		target: 'browser'
	});
	if (!build.success) throw Error(build.logs.join('\n'));
	const [output] = build.outputs;
	if (!output) throw Error('Missing browser fixture');
	const js = await output.text();
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname === '/fixture.js')
				return new Response(js, {
					headers: { 'content-type': 'text/javascript' }
				});

			return new Response(
				`<html><head><style data-absolute-route-slot="0" nonce="route-test">${vueRouteStyleText(data, 0)}</style><script id="absolute-spa-css" type="application/json" nonce="route-test">${JSON.stringify(data)}</script></head><body><main class="a">/a</main><script type="module" nonce="route-test" src="/fixture.js"></script></body></html>`,
				{
					headers: {
						'content-security-policy':
							"script-src 'self' 'nonce-route-test'; style-src 'nonce-route-test'",
						'content-type': 'text/html'
					}
				}
			);
		}
	});
	try {
		const session = await openPage(`http://localhost:${server.port}/a`, {
			viewport: { height: 800, width: 390 }
		});
		try {
			const { page } = session;
			await page.waitForFunction(() => Reflect.get(window, 'ready'));
			expect(await page.locator('style').count()).toBe(1);
			expect(
				await page
					.locator('main')
					.evaluate((e) => getComputedStyle(e).color)
			).toBe('rgb(1, 2, 3)');
			await page.evaluate(() =>
				document.styleSheets[0]?.insertRule(
					'.a { background: rgb(8, 9, 10) }',
					1
				)
			);
			await page.evaluate(() => Reflect.get(window, 'go')('/b'));
			expect(
				await page.locator('main').evaluate((e) => ({
					color: getComputedStyle(e).color,
					padding: getComputedStyle(e).padding
				}))
			).toEqual({ color: 'rgb(4, 5, 6)', padding: '7px' });
			expect(await page.locator('style').count()).toBe(2);
			expect(
				await page
					.locator('style[data-absolute-route-slot="1"]')
					.evaluate((e) => (e as HTMLStyleElement).nonce)
			).toBe('route-test');
			await page.goBack();
			await page.waitForFunction(
				() => document.querySelector('main')?.textContent === '/a'
			);
			expect(
				await page
					.locator('main')
					.evaluate((e) => getComputedStyle(e).backgroundColor)
			).toBe('rgb(8, 9, 10)');
			await page.evaluate(() => Reflect.get(window, 'go')('/b'));
			expect(await page.locator('style').count()).toBe(2);
			await page.evaluate(() => Reflect.get(window, 'go')('/custom'));
			expect(await page.locator('style').count()).toBe(3);
		} finally {
			await session.close();
		}
	} finally {
		server.stop(true);
	}
}, 60_000);
