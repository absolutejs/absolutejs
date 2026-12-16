import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Image } from '../../../src/react/components/Image';
import { servedAsIs } from '../../../src/utils/imageClient';

describe('images served as written', () => {
	test('SVGs, data: and blob: URLs skip the optimizer, as in Next.js', () => {
		expect(servedAsIs('/vercel.svg', false)).toBe(true);
		expect(servedAsIs('/logo.SVG?v=2', undefined)).toBe(true);
		expect(servedAsIs('data:image/png;base64,AAAA', false)).toBe(true);
		expect(servedAsIs('blob:https://site/1', false)).toBe(true);
		expect(servedAsIs('/photo.jpg', true)).toBe(true);
		expect(servedAsIs('/photo.jpg', false)).toBe(false);
		expect(servedAsIs('/svg/photo.png', false)).toBe(false);
	});

	test('the React Image points an SVG at the file, with no srcset', () => {
		const html = renderToStaticMarkup(
			createElement(Image, {
				alt: 'Vercel',
				height: 16,
				src: '/vercel.svg',
				width: 72
			})
		);
		expect(html).toContain('src="/vercel.svg"');
		expect(html).not.toContain('srcSet');
		expect(html).not.toContain('/_absolute/image');
	});
});
