import { chromium } from 'playwright';
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) =>
	console.log('CONSOLE', m.type(), m.text().slice(0, 300))
);
page.on('requestfinished', async (q) => {
	const r = await q.response();
	if (q.url().includes('/api/'))
		console.log(
			'API',
			r?.status(),
			(await r?.text().catch((e) => 'ERR ' + e.message))?.slice(0, 100)
		);
});
page.on('requestfailed', (q) =>
	console.log('FAILED', q.url(), q.failure()?.errorText)
);
await page.goto('http://localhost:4719/profile', { waitUntil: 'load' });
await page.waitForTimeout(3000);
console.log(
	'hydrated?',
	await page.evaluate(() =>
		Boolean(
			(document.body as any)?._reactRootContainer ||
			Object.keys(document.getElementById('__next') ?? {}).some((k) =>
				k.startsWith('__react')
			)
		)
	)
);
await browser.close();
