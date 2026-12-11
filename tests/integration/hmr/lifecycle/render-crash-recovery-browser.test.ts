import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { openPage } from '../../../helpers/browser';
import { startDevServer, type DevServer } from '../../../helpers/devServer';
import { rmSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { mutateFile, restoreAllFiles } from '../../../helpers/file';

/* A half-written edit that crashes the page while it renders, then the edit
 * that finishes it (Studio, 2026-11-29: a component used before the line
 * importing it was written). The open page must come back by itself, as the
 * fix hot-applies, without a reload. */

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..', '..');
const APP = resolve(PROJECT_ROOT, 'example/react/components/App.tsx');
const HEADING = '<h1>AbsoluteJS + React</h1>';
const BADGE = resolve(PROJECT_ROOT, 'example/react/components/Badge.tsx');

const loaded = async (page: Page) => {
	await page.waitForFunction(
		() =>
			document.querySelector('h1')?.textContent?.trim() ===
			'AbsoluteJS + React',
		undefined,
		{ timeout: 60_000 }
	);
	await page.evaluate(() => {
		Object.assign(window, { __notReloaded: true });
	});
};
const recovered = async (page: Page, selector: string) => {
	await page.waitForFunction(
		(wanted) => document.querySelector(wanted) !== null,
		selector,
		{ timeout: 30_000 }
	);
	expect(
		await page.evaluate(() =>
			document.querySelector('h1')?.textContent?.trim()
		)
	).toBe('AbsoluteJS + React');
};

let server: DevServer | undefined;

beforeAll(async () => {
	server = await startDevServer();
}, 120_000);

afterAll(async () => {
	await server?.kill();
	restoreAllFiles();
	rmSync(BADGE, { force: true });
});

describe('a render crash from a half-written edit', () => {
	test('recovers when the finishing edit hot-applies', async () => {
		if (!server) throw new Error('the dev server is not running');
		const session = await openPage(`${server.baseUrl}/react`, {
			waitUntil: 'load'
		});
		try {
			const { page } = session;
			await page.waitForFunction(
				() =>
					document.querySelector('h1')?.textContent?.trim() ===
					'AbsoluteJS + React',
				undefined,
				{ timeout: 60_000 }
			);
			/* Survives only if the page is never reloaded. */
			await page.evaluate(() => {
				Object.assign(window, { __notReloaded: true });
			});

			/* Used, not yet defined: a ReferenceError while rendering. */
			mutateFile(APP, (contents) =>
				contents.replace(HEADING, `${HEADING}<Recovered />`)
			);
			await page.waitForFunction(
				() => document.querySelector('h1') === null,
				undefined,
				{ timeout: 30_000 }
			);

			/* The rest of the edit arrives. */
			mutateFile(
				APP,
				(contents) =>
					`${contents}\nconst Recovered = () => <p id="recovered">recovered</p>;\n`
			);
			await page.waitForFunction(
				() => document.querySelector('#recovered') !== null,
				undefined,
				{ timeout: 30_000 }
			);
			expect(
				await page.evaluate(() =>
					document.querySelector('h1')?.textContent?.trim()
				)
			).toBe('AbsoluteJS + React');
			expect(
				await page.evaluate(
					() => (window as { __notReloaded?: boolean }).__notReloaded
				)
			).toBe(true);
		} finally {
			await session.close();
		}
	}, 120_000);

	test('recovers when the finishing edit imports a file the page never loaded', async () => {
		if (!server) throw new Error('the dev server is not running');
		restoreAllFiles();
		/* The component's own file is written first, as the builder does. */
		writeFileSync(
			BADGE,
			"export const Badge = () => <p id='badge'>badge</p>;\n"
		);
		const session = await openPage(`${server.baseUrl}/react`, {
			waitUntil: 'load'
		});
		try {
			const { page } = session;
			await loaded(page);
			mutateFile(APP, (contents) =>
				contents.replace(HEADING, `${HEADING}<Badge />`)
			);
			await page.waitForFunction(
				() => document.querySelector('h1') === null,
				undefined,
				{ timeout: 30_000 }
			);
			mutateFile(
				APP,
				(contents) => `import { Badge } from './Badge';\n${contents}`
			);
			await recovered(page, '#badge');
		} finally {
			await session.close();
		}
	}, 120_000);

	test('recovers from a module that throws as it loads, by reloading', async () => {
		if (!server) throw new Error('the dev server is not running');
		restoreAllFiles();
		const session = await openPage(`${server.baseUrl}/react`, {
			waitUntil: 'load'
		});
		try {
			const { page } = session;
			await loaded(page);
			mutateFile(
				APP,
				(contents) => `${contents}\nconst label = Missing.label;\n`
			);
			await Bun.sleep(3_000);
			mutateFile(APP, (contents) =>
				contents
					.replace(
						'const label = Missing.label;',
						"const label = 'loaded';"
					)
					.replace(HEADING, `${HEADING}<p id="loaded">{label}</p>`)
			);
			/* It reloads: it never started, so there is nothing to patch. */
			await recovered(page, '#loaded');
		} finally {
			await session.close();
		}
	}, 120_000);
});
