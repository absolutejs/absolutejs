// Keep one browser page active at a time and consume stream reads in order.
/* eslint-disable no-await-in-loop */
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { chromium } from 'playwright';
const base = `http://127.0.0.1:${process.argv[2]}`;
import assert from 'node:assert/strict';
const checkIslands = async (page, response, errors) => {
	await page.waitForFunction(
		() =>
			document.querySelectorAll(
				'[data-island="true"][data-hydrated="true"]'
			).length === 3,
		undefined,
		{ timeout: 9000 }
	);

	const html = await response.text();
	const counters = ['angular', 'svelte', 'vue', 'react'];
	for (const framework of counters) {
		const label = `${framework}-42:`;
		assert(html.includes(`${label}0`), `Missing ${label} in SSR`);
		const button = page.getByRole('button', {
			exact: true,
			name: `${label}0`
		});
		await button.click({ timeout: 4500 });
		await page
			.getByRole('button', { exact: true, name: `${label}1` })
			.waitFor({ timeout: 3500 });
	}
	// React's state change must preserve all three hydrated islands.
	for (const framework of counters) {
		const label = `${framework}-42:`;
		await page
			.getByRole('button', { exact: true, name: `${label}1` })
			.click({ timeout: 3500 });
		await page
			.getByRole('button', { exact: true, name: `${label}2` })
			.waitFor({ timeout: 3500 });
	}
	assert.deepEqual(errors, []);
	console.log('islands SSR and interaction passed');
};
const checkFramework = async (page, resp, framework, errors) => {
	assert(
		(await resp.text()).includes(
			framework === 'react'
				? 'GOOD_PAGE'
				: `${framework.toUpperCase()}_COMPILE_HOME`
		)
	);
	const sel = {
		angular: '#counter',
		react: '#increment',
		svelte: '#svelte-increment',
		vue: '#vue-increment'
	}[framework];
	if (framework !== 'angular')
		await page
			.getByText(
				`${
					framework === 'react' ? '' : `${framework.toUpperCase()}_`
				}CLIENT_READY`,
				{ exact: true }
			)
			.waitFor({ timeout: 4500 });
	await page.locator(sel).click({ timeout: 3500 });
	await page.waitForFunction(
		(s) => document.querySelector(s)?.textContent.includes('1'),
		sel,
		{ timeout: 3000 }
	);
	assert.deepEqual(errors, []);
	console.log(framework, 'SSR and hydration passed');
};
const checkPage = async (browser, framework) => {
	const page = await browser.newPage();
	const errors = [];
	try {
		await page.route('**/*', (route) =>
			route.request().url().startsWith(`${base}/`)
				? route.continue()
				: route.abort()
		);
		page.on('pageerror', (error) =>
			errors.push(error.message.slice(0, 110))
		);
		page.on('response', (response) => {
			if (response.status() >= 400)
				errors.push(`${response.status()}: ${response.url()}`);
		});
		page.on('console', (message) => {
			if (message.type() === 'error')
				errors.push(message.text().slice(0, 120));
		});
		const resp = await page.goto(`${base}/${framework}/42`, {
			timeout: 9000
		});
		assert.equal(resp.status(), 200);
		if (framework === 'islands') await checkIslands(page, resp, errors);
		else await checkFramework(page, resp, framework, errors);
	} finally {
		await page.close();
	}
};
const checks = async () => {
	const browser = await chromium.launch();
	try {
		for (const framework of [
			'islands',
			'react',
			'svelte',
			'vue',
			'angular'
		])
			await checkPage(browser, framework);
	} finally {
		await browser.close();
	}
	for (const [path, expected] of [
		['opaque.json', '{"opaque":true}\n'],
		['opaque.html', '<p>opaque</p>\n'],
		['addon', 'b6af799203c1934ae1a32ae7c7600607'],
		['wasm', '42']
	]) {
		const response = await fetch(`${base}/${path}`);
		const body = await response.text();
		console.log(path, response.status, body.slice(0, 130));
		assert.equal(response.status, 200);
		assert.equal(body, expected);
	}
	// JIT needs these files on disk for SSR, never as HTTP routes.
	for (const path of [
		'node_modules/vue/package.json',
		'node_modules/svelte/package.json'
	]) {
		const response = await fetch(`${base}/${path}`);
		assert.equal(response.status, 404, path);
	}
	const stream = (await fetch(`${base}/stream`)).body.getReader();
	const chunks = [];
	while (true) {
		const { value, done } = await stream.read();
		if (done) break;
		chunks.push([Buffer.from(value).toString(), Date.now()]);
	}
	console.log('stream', chunks);
	assert.deepEqual(
		chunks.map((chunk) => chunk[0]),
		['start', 'end']
	);
	assert(chunks[1][1] - chunks[0][1] > 200);
	const slots = await fetch(`${base}/slots/42`);
	assert.equal(slots.status, 200);
	let html = '';
	let early = false;
	for await (const part of slots.body) {
		html += Buffer.from(part).toString();
		if (
			html.includes('fixture fast resolved') &&
			!html.includes('fixture slow resolved')
		)
			early = true;
	}
	assert(html.includes('fast loading') && html.includes('slow loading'));
	assert(
		early && html.includes('fixture slow resolved'),
		'expected two separate SSR slot patches'
	);
	console.log('progressive SSR passed');
	await new Promise((resolve, reject) => {
		const ws = new WebSocket(`${base.replace('http', 'ws')}/echo`);
		const timer = setTimeout(() => {
			ws.close();
			reject(Error('echo timeout'));
		}, 4000);
		ws.onopen = () => ws.send('ping');
		ws.onmessage = ({ data }) => {
			clearTimeout(timer);
			ws.close();
			if (data !== 'echo:ping') reject(Error('wrong echo'));
			else resolve();
		};
		ws.onerror = reject;
	});
	console.log('websocket passed');
};
await checks();
