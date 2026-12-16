import { chromium } from 'playwright';
const port = Number(process.argv[2]);
const path = process.argv[3] ?? '/';
for (let i = 0; i < 80; i++) {
	try {
		await fetch(`http://localhost:${port}/`);
		break;
	} catch {
		await Bun.sleep(500);
	}
}
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('response', (r) => {
	if (r.status() >= 400) console.log(r.status(), r.url());
});
page.on('pageerror', (e) => console.log('PAGEERROR', e.stack?.slice(0, 600)));
page.on('console', (m) => {
	if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 300));
});
await page.goto(`http://localhost:${port}${path}`, { waitUntil: 'load' });
await page.waitForTimeout(1500);
await browser.close();
