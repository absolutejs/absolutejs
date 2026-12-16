import { describe, expect, test } from 'bun:test';
import {
	capturedLocale,
	isLocaleCopyRoute,
	localeCopyRoute,
	parseLocaleCopy,
	PRERENDER_LOCALE_HEADER
} from '../../../src/core/prerenderLocaleCopies';
import {
	PRERENDER_BYPASS_HEADER,
	PRERENDER_BYPASS_TOKEN
} from '../../../src/core/prerender';

/* A locale's stored copy of a page, under `negotiate` and `domain`. */

describe('a locale copy’s route', () => {
	test('round-trips through the page and locale it stands for', () => {
		['/', '/about', '/blog/hello-world'].forEach((route) => {
			const copy = localeCopyRoute(route, 'fr');

			expect(isLocaleCopyRoute(copy)).toBe(true);
			expect(parseLocaleCopy(copy)).toEqual({ locale: 'fr', route });
		});
		expect(localeCopyRoute('/', 'fr')).toBe('/_locale/fr/index');
	});

	test('is not any other route', () => {
		expect(parseLocaleCopy('/about')).toBeUndefined();
		expect(parseLocaleCopy('/_locale/fr')).toBeUndefined();
		expect(parseLocaleCopy('/_locale//about')).toBeUndefined();
		expect(isLocaleCopyRoute('/about')).toBe(false);
	});
});

describe('the capture header', () => {
	test('is ignored on a visitor’s request', () => {
		const request = new Request('http://localhost/about', {
			headers: { [PRERENDER_LOCALE_HEADER]: 'fr' }
		});

		expect(capturedLocale(request)).toBeUndefined();
	});

	test('is honoured on the server’s own signed capture', () => {
		const request = new Request('http://localhost/about', {
			headers: new Headers([
				[PRERENDER_LOCALE_HEADER, 'fr'],
				[PRERENDER_BYPASS_HEADER, PRERENDER_BYPASS_TOKEN],
				['X-Absolute-Partial-Shell', '1']
			])
		});

		expect(capturedLocale(request)).toBe('fr');
	});
});
