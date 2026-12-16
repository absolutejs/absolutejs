import { describe, expect, test } from 'bun:test';
import { renderReactIslandToHtml } from '../../../src/core/islandSsr';

const ThemeSwitcher = () => (
	<>
		<script dangerouslySetInnerHTML={{ __html: 'window.mode = 1;' }} />
		<button className="switch" type="button" />
	</>
);

const WithHoisted = () => (
	<>
		<script async src="/widget.js" />
		<p>content</p>
	</>
);

describe('an island rendered on the server', () => {
	test('keeps an inline script it renders first, and what follows', async () => {
		const html = await renderReactIslandToHtml(ThemeSwitcher, {});
		expect(html).toContain('<script>window.mode = 1;</script>');
		expect(html).toContain('class="switch"');
	});

	test('drops the async script React hoists out of the fragment', async () => {
		const html = await renderReactIslandToHtml(WithHoisted, {});
		expect(html).not.toContain('widget.js');
		expect(html).toContain('<p>content</p>');
	});
});
