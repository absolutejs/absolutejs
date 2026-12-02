import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import {
	captureSsrTextBaselines,
	prepareBrowserTranslationHydration
} from '../../../src/client/browserTranslation';

/* React runs scheduled work inside act() instead of on its scheduler, so
 * nothing is left to fire after the fake browser is unregistered: a timer
 * that outlived a fixed sleep read `window` after afterAll removed it and
 * failed CI (absolutejs#421, 2026-12-02). */
beforeAll(() => {
	GlobalRegistrator.register();
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
});
afterAll(() => GlobalRegistrator.unregister());

describe('React browser translation hydration', () => {
	test('keeps browser-translated text without a hydration mismatch', async () => {
		document.body.innerHTML =
			'<div id="root"><section><h3>AI Matching</h3></section></div>';
		const container = document.querySelector<HTMLElement>('#root');
		const heading = document.querySelector<HTMLElement>('h3');
		if (container === null || heading === null)
			throw new Error('fixture missing');
		captureSsrTextBaselines(container);
		heading.textContent = 'AIマッチング';
		const errors: unknown[][] = [];
		const originalError = console.error;
		console.error = (...args) => errors.push(args);

		const restoreTranslation =
			prepareBrowserTranslationHydration(container);
		let root: ReturnType<typeof hydrateRoot> | undefined;
		await act(async () => {
			root = hydrateRoot(
				container,
				<section>
					<h3>AI Matching</h3>
				</section>
			);
		});
		restoreTranslation();

		console.error = originalError;
		expect(container.querySelector('h3')?.textContent).toBe('AIマッチング');
		expect(errors).toHaveLength(0);
		await act(async () => root?.unmount());
	});
});
