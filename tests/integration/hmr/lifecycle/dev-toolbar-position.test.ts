import { expect, test } from 'bun:test';
import { openPage } from '../../../helpers/browser';
import { startDevServer } from '../../../helpers/devServer';

test('phone toolbar leaves the center action tappable and remembers a dragged corner', async () => {
	const server = await startDevServer();
	try {
		const session = await openPage(`${server.baseUrl}/react`, {
			viewport: { height: 844, width: 390 }
		});
		try {
			const { page } = session;
			const pill = page.getByRole('button', {
				name: 'AbsoluteJS dev toolbar'
			});
			await pill.waitFor();
			await page.evaluate(() => {
				const button = document.createElement('button');
				button.id = 'dock-action';
				button.textContent = 'Add';
				Object.assign(button.style, {
					bottom: '0',
					height: '56px',
					left: '50%',
					position: 'fixed',
					transform: 'translateX(-50%)',
					width: '56px'
				});
				button.onclick = () => {
					button.textContent = 'Added';
				};
				document.body.append(button);
			});
			const cdp = await page.context().newCDPSession(page);
			await cdp.send('Emulation.setTouchEmulationEnabled', {
				enabled: true
			});
			const touch = async (
				type: 'touchStart' | 'touchMove' | 'touchEnd',
				x = 0,
				y = 0
			) =>
				cdp.send('Input.dispatchTouchEvent', {
					touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
					type
				});
			await touch('touchStart', 195, 816);
			await touch('touchEnd');
			expect(await page.locator('#dock-action').textContent()).toBe(
				'Added'
			);
			const box = await pill.boundingBox();
			if (!box) throw new Error('Missing toolbar button');
			expect(box.width).toBe(44);
			const x = box.x + box.width / 2;
			const y = box.y + box.height / 2;
			await touch('touchStart', x, y);
			await touch('touchEnd');
			expect(await pill.getAttribute('aria-expanded')).toBe('true');
			await touch('touchStart', x, y);
			await touch('touchMove', 180, 400);
			await touch('touchMove', 24, 30);
			await touch('touchEnd');
			expect(await pill.getAttribute('aria-expanded')).toBe('true');
			await page.reload();
			await pill.waitFor();
			const moved = await pill.boundingBox();
			expect(moved?.x).toBe(16);
			expect(moved?.y).toBe(16);
			const selector = page.getByLabel('Toolbar position');
			await selector.selectOption('top-right');
			expect((await pill.boundingBox())?.x).toBe(330);
			await pill.press('Enter');
			expect(await pill.getAttribute('aria-expanded')).toBe('false');
			await page.mouse.move(352, 38);
			await page.mouse.down();
			await page.mouse.move(32, 810, { steps: 8 });
			await page.mouse.up();
			expect((await pill.boundingBox())?.x).toBe(16);
			expect((await pill.boundingBox())?.y).toBe(784);
			expect(await pill.getAttribute('aria-expanded')).toBe('false');
		} finally {
			await session.close();
		}
	} finally {
		await server.kill();
	}
}, 90_000);
