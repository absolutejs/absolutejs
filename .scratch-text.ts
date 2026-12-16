import { chromium } from 'playwright';
const b = await chromium.launch();
for (const url of process.argv.slice(2)) {
	const p = await b.newPage();
	await p.goto(url, { waitUntil: 'load' });
	await p.waitForTimeout(1500);
	console.log(
		'==',
		url,
		JSON.stringify(
			(await p.evaluate(() => document.body?.innerText ?? '')).slice(
				0,
				300
			)
		)
	);
	console.log(
		'   html head:',
		(await p.content()).slice(0, 200).replace(/\n/g, ' ')
	);
}
await b.close();
