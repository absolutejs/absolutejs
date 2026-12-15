import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Script } from '../../../src/react/components/Script';

/* A page moved from `next/script` keeps its call sites: `absolute migrate`
 * renames the import and nothing else. These pin that the two spellings
 * such a page arrives with render the tag the native props would. */

describe('<Script> with the spellings a Next.js page uses', () => {
	test('plain data-* attributes configure the tag like `data`', () => {
		const next = renderToStaticMarkup(
			<Script data-domain="example.com" src="/analytics.js" />
		);
		const native = renderToStaticMarkup(
			<Script data={{ domain: 'example.com' }} src="/analytics.js" />
		);

		expect(next).toContain('data-domain="example.com"');
		expect(next).toBe(native);
	});

	test('children are inline source, like `code`', () => {
		const next = renderToStaticMarkup(
			<Script id="boot">{'window.booted = true;'}</Script>
		);
		const native = renderToStaticMarkup(
			<Script code="window.booted = true;" id="boot" />
		);

		expect(next).toContain('window.booted = true;');
		expect(next).toBe(native);
	});

	/* Both given: the explicit prop is the one written on purpose. */
	test('`data` wins over a data-* attribute of the same name, `code` over children', () => {
		const html = renderToStaticMarkup(
			<Script
				code="window.a = 1;"
				data={{ domain: 'b' }}
				data-domain="a"
				id="x"
			>
				{'window.a = 2;'}
			</Script>
		);

		expect(html).toContain('data-domain="b"');
		expect(html).toContain('window.a = 1;');
		expect(html).not.toContain('window.a = 2;');
	});
});
