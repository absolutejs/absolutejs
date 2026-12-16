import { chromium } from 'playwright';
const wait = async (u: string) => {
	for (let i = 0; i < 80; i++) {
		try {
			await fetch(u);
			return;
		} catch {
			await Bun.sleep(500);
		}
	}
};
const path = process.argv[2] ?? '/';
await wait('http://localhost:4719/');
await wait('http://localhost:4720/');
const browser = await chromium.launch();
for (const port of [4719, 4720]) {
	const page = await browser.newPage();
	await page.goto(`http://localhost:${port}${path}`, { waitUntil: 'load' });
	await page.waitForTimeout(1500);
	console.log(
		port,
		JSON.stringify(
			(await page.innerText('body')).replace(/\s+/g, ' ')
		).slice(0, 400)
	);
	await page.close();
}
await browser.close();
