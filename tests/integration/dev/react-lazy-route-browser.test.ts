import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { openPage } from '../../helpers/browser';

test('a cold lazy route finishes its suspended render without React errors', async () => {
	const bundle = await Bun.build({
		define: { 'process.env.NODE_ENV': '"development"' },
		entrypoints: [
			resolve(
				import.meta.dir,
				'../../fixtures/react-lazy-route/client.tsx'
			)
		],
		target: 'browser'
	});
	const [script] = bundle.outputs;
	if (!script) throw new Error('Missing lazy route fixture bundle');
	const errors: string[] = [];
	const session = await openPage('about:blank', {
		onPage(page) {
			page.on('console', (message) => {
				if (message.type() === 'error') errors.push(message.text());
			});
			page.on('pageerror', (error) => errors.push(error.message));
		}
	});
	try {
		const { page } = session;
		await page.setContent(
			'<main></main><button>Resolve page module</button><button id="rerender">Render again</button>'
		);
		await page.addScriptTag({
			content: await script.text(),
			type: 'module'
		});
		await page.getByText('Loading billing').waitFor();
		await page.getByRole('button', { name: 'Resolve page module' }).click();
		await page.getByRole('heading', { name: 'Billing 1' }).waitFor();
		await page.getByLabel('Draft').fill('unsaved');
		await page.getByRole('button', { name: 'Render again' }).click();
		await page.getByRole('heading', { name: 'Billing 2' }).waitFor();
		expect(await page.getByLabel('Draft').inputValue()).toBe('unsaved');
		expect(errors).toEqual([]);
	} finally {
		await session.close();
	}
}, 30_000);
