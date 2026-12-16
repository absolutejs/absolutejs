import { chromium } from 'playwright';
for (let i = 0; i < 80; i++) {
	try {
		await fetch('http://localhost:4719/');
		break;
	} catch {
		await Bun.sleep(500);
	}
}
const html = await (await fetch('http://localhost:4719/')).text();
console.log(
	'SSR pixel tags:',
	(html.match(/<script[^>]*pixel[^>]*>/g) ?? []).join('\n  ')
);
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) =>
	console.log('CONSOLE', m.type(), m.text().slice(0, 1500))
);
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('request', (r) => {
	if (r.url().includes('pixel')) console.log('REQ', r.url());
});
await page.goto('http://localhost:4719/', { waitUntil: 'load' });
await page.waitForTimeout(4000);
console.log(
	await page.evaluate(() =>
		[...document.querySelectorAll('script')]
			.filter((s) => (s.src + s.outerHTML).includes('pixel'))
			.map((s) => s.outerHTML.slice(0, 160))
	)
);
await browser.close();
