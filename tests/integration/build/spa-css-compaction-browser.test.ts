import { expect, test } from 'bun:test';
import { compactSpaCss } from '../../../src/build/compactSpaCss';
import { openPage } from '../../helpers/browser';

// Exercise real browser cascade across client-side routes and viewport changes.
// CSSOM mutations remain available to both the page and recording tools.
test('compacted route CSS preserves cascade, navigation, layers and CSSOM updates', async () => {
	const shared = '.shared { color: rgb(220, 10, 10); padding: 12px }';
	const css = `@layer base, top;
@layer base { .shared { border: 3px solid blue } }
${shared}
.a { color: rgb(10, 20, 230) }
${shared}
.shared { padding: 16px }
.b { color: rgb(10, 150, 20) }
${shared}
@media (max-width: 600px) { .shared { padding: 20px } }
@layer top { .shared { border-color: green } }`;
	const compacted = compactSpaCss(css);
	expect(compacted.length).toBeLessThan(css.length);
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const optimized = new URL(request.url).searchParams.has('compact');

			return new Response(
				`<html><head><style>${optimized ? compacted : css}</style></head><body>
<button id="a">A</button><button id="b">B</button><main class="shared a">Route A</main>
<script>const render=()=>{const route=location.hash==='#b'?'b':'a';document.querySelector('main').className='shared '+route;document.querySelector('main').textContent='Route '+route};document.querySelector('#a').onclick=()=>{location.hash='a'};document.querySelector('#b').onclick=()=>{location.hash='b'};window.onhashchange=render;render();</script>
</body></html>`,
				{ headers: { 'content-type': 'text/html' } }
			);
		}
	});
	try {
		for (const width of [390, 1280]) {
			const results = [];
			for (const optimized of [false, true]) {
				const session = await openPage(
					`http://localhost:${server.port}/?${optimized ? 'compact' : ''}`,
					{ viewport: { height: 800, width } }
				);
				try {
					const { page } = session;
					const sample = () =>
						page.locator('main').evaluate((element) => {
							const style = getComputedStyle(element);

							return {
								border: style.border,
								color: style.color,
								padding: style.padding,
								text: element.textContent
							};
						});
					const routeA = await sample();
					await page.click('#b');
					await page.waitForFunction(
						() =>
							document.querySelector('main')?.textContent ===
							'Route b'
					);
					const routeB = await sample();
					await page.goBack();
					await page.waitForFunction(
						() =>
							document.querySelector('main')?.textContent ===
							'Route a'
					);
					expect(await sample()).toEqual(routeA);
					await page.evaluate(() => {
						const [sheet] = document.styleSheets;
						sheet?.insertRule(
							'.shared { background: rgb(1, 2, 3) }',
							sheet.cssRules.length
						);
					});
					const dynamic = await page
						.locator('main')
						.evaluate(
							(element) =>
								getComputedStyle(element).backgroundColor
						);
					expect(dynamic).toBe('rgb(1, 2, 3)');
					results.push({ dynamic, routeA, routeB });
				} finally {
					await session.close();
				}
			}
			expect(results[1]).toEqual(results[0]);
		}
	} finally {
		server.stop(true);
	}
}, 60_000);
