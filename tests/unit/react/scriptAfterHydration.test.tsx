import { describe, expect, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runWithAbsoluteRequest } from '../../../src/core/requestContext';
import { Script } from '../../../src/react/components/Script';
import { markPageHydrates } from '../../../src/utils/scriptHydrationRef';

const hydrating = (node: ReactNode) =>
	runWithAbsoluteRequest(new Request('http://localhost/'), () => {
		markPageHydrates();

		return renderToStaticMarkup(node);
	});

describe('<Script> on a page that hydrates', () => {
	test('an afterInteractive script renders inert, to run after hydration', () => {
		const html = hydrating(<Script id="pixel" src="/pixel.js" />);
		expect(html).toContain('type="text/plain"');
		expect(html).toContain('data-absolute-script-pending');
		// Nothing claims it as running before it has run.
		expect(html).not.toContain('data-absolute-script="pixel"');
	});

	test('a beforeInteractive script stays live', () => {
		const html = hydrating(
			<Script src="/consent.js" strategy="beforeInteractive" />
		);
		expect(html).not.toContain('text/plain');
		expect(html).toContain('src="/consent.js"');
	});

	test('a page that never hydrates keeps the live tag', () => {
		const html = renderToStaticMarkup(
			<Script id="pixel" src="/pixel.js" />
		);
		expect(html).not.toContain('text/plain');
		expect(html).toContain('data-absolute-script="pixel"');
		expect(html).toContain('defer');
	});
});
