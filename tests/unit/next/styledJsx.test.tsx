import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
	StyleRegistry,
	createStyleRegistry
} from '../../../src/next/styledJsx';

describe('styled-jsx registry in a converted app', () => {
	test('renders its children and collects nothing', () => {
		const registry = createStyleRegistry();
		expect(
			renderToStaticMarkup(
				<StyleRegistry registry={registry}>
					<p>Hi</p>
				</StyleRegistry>
			)
		).toBe('<p>Hi</p>');
		expect(registry.styles()).toBeNull();
	});
});
