import { describe, expect, test } from 'bun:test';
import { css, jsx } from '@emotion/react';
import { createElement } from 'react';
import styled from 'styled-components';
import { handleReactPageRequest } from '../../../src/react';

/* What a CSS-in-JS library renders on the server through a React page,
 * which docs/INLINE_STYLESHEETS.md describes. React pages stream, so a
 * library has to write its styles into the output as it renders; one that
 * collects them and expects them to be put in the head afterwards has no
 * hook for that here. */

const pageHtml = async (Body: () => ReturnType<typeof createElement>) => {
	const Page = () =>
		createElement(
			'html',
			null,
			createElement('head', null, createElement('title', null, 't')),
			createElement('body', null, createElement(Body))
		);
	const response = await handleReactPageRequest({
		client: 'none',
		Page
	});

	return response.text();
};

describe('CSS-in-JS on a streamed React page', () => {
	test('Emotion writes its rules into the page next to the element', async () => {
		const Emotion = () =>
			jsx(
				'p',
				{ css: css({ color: 'rebeccapurple' }), id: 'styled' },
				'hello'
			);
		const html = await pageHtml(Emotion);
		const style = /<style data-emotion="[^"]+"[^>]*>([^<]*)<\/style>/.exec(
			html
		);
		expect(style?.[1]).toContain('color:rebeccapurple');
		// The rule arrives before the element it styles, so it is never
		// painted unstyled.
		expect(html.indexOf('<style data-emotion')).toBeLessThan(
			html.indexOf('id="styled"')
		);
	});

	test('styled-components renders the class name but not its rules', async () => {
		const Title = styled.p`
			color: rebeccapurple;
		`;
		const StyledComponents = () => createElement(Title, null, 'hello');
		const html = await pageHtml(StyledComponents);
		// The element carries the generated class...
		expect(html).toMatch(/<p class="[^"]+">hello<\/p>/);
		// ...but the rule stays in the server's sheet, since nothing collects
		// it with ServerStyleSheet. It is added when the page's JavaScript
		// runs. If this starts failing, the docs' CSS-in-JS section is out of
		// date.
		expect(html).not.toContain('rebeccapurple');
	});
});
