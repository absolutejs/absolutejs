import { chromium } from 'playwright';
for (let i = 0; i < 80; i++) {
	try {
		await fetch('http://localhost:4719/');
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
await page.goto(`http://localhost:4719${process.argv[2] ?? '/'}`, {
	waitUntil: 'load'
});
await page.waitForTimeout(1500);
await browser.close();
