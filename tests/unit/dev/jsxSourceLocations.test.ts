import { describe, expect, test } from 'bun:test';
import {
	annotateJsxSources,
	SOURCE_LOCATION_PROP
} from '../../../src/dev/jsxSourceLocations';
import { jsxDEV } from '../../../src/react/jsxDevRuntimeCompat';

/* Where each JSX element was written, for Studio's visual editor: the dev
 * server adds the location as a prop, and the framework's jsxDEV takes it
 * off and keeps it against the element's props. */

const locations = (code: string) =>
	[
		...annotateJsxSources(code, 'src/pages/Home.tsx').matchAll(
			/__absoluteSource="([^"]+)"/gu
		)
	].map((match) => match[1]);

describe('annotating JSX with where it was written', () => {
	test('every element and component gets its own line and column', () => {
		const code = [
			'export const Home = () => (',
			'  <main className="page">',
			'    <Card title="Pilates" />',
			'    <p>',
			'      Hello',
			'    </p>',
			'  </main>',
			');'
		].join('\n');

		expect(locations(code)).toEqual([
			'src/pages/Home.tsx:2:3',
			'src/pages/Home.tsx:3:5',
			'src/pages/Home.tsx:4:5'
		]);
	});

	test('the location goes before the attributes, so a spread cannot drop it', () => {
		const annotated = annotateJsxSources(
			'const A = (p: P) => <Box<T> {...p} id="a" />;',
			'a.tsx'
		);

		expect(annotated).toContain(
			`<Box<T> ${SOURCE_LOCATION_PROP}="a.tsx:1:21" {...p} id="a" />`
		);
	});

	test('fragments, member tags and elements inside expressions', () => {
		const code = [
			'const List = ({ items }) => (',
			'  <>',
			'    {items.map((item) => <Motion.li key={item}>{item}</Motion.li>)}',
			'  </>',
			');'
		].join('\n');

		// The fragment can't take a prop; the mapped element is one line,
		// shared by every item it renders.
		expect(locations(code)).toEqual(['src/pages/Home.tsx:3:26']);
	});

	test('code without JSX, or that does not parse, is left alone', () => {
		expect(annotateJsxSources('export const a = 1 < 2;', 'a.ts')).toBe(
			'export const a = 1 < 2;'
		);
		const broken = 'const A = () => <div';
		expect(() => annotateJsxSources(broken, 'a.tsx')).not.toThrow();
	});
});

describe("the framework's jsxDEV", () => {
	/* Props as the dev server's annotated JSX passes them. */
	const withLocation = (
		props: Record<string, unknown>,
		location: string
	): Record<string, unknown> => ({
		...props,
		[SOURCE_LOCATION_PROP]: location
	});
	type SourceOf = (props: unknown) => string | undefined;
	const sourceOf = (props: unknown) => {
		const lookup: unknown = Reflect.get(globalThis, '__absoluteSourceOf');

		return typeof lookup === 'function'
			? (lookup as SourceOf)(props)
			: undefined;
	};

	test('takes the location off before React sees it, and keeps it for the element', () => {
		const element = jsxDEV(
			'div',
			withLocation({ className: 'page' }, 'src/pages/Home.tsx:2:3')
		);

		expect(element.props).toEqual({ className: 'page' });
		expect(sourceOf(element.props)).toBe('src/pages/Home.tsx:2:3');
	});

	test('a component never receives it, and its call site is known', () => {
		const Card = (props: { title: string }) => props.title;
		const element = jsxDEV(
			Card,
			withLocation({ title: 'Pilates' }, 'src/pages/Home.tsx:3:5')
		);

		expect(element.props).toEqual({ title: 'Pilates' });
		expect(sourceOf(element.props)).toBe('src/pages/Home.tsx:3:5');
	});

	test('an element written without one has none', () => {
		expect(
			sourceOf(jsxDEV('span', { children: 'x' }).props)
		).toBeUndefined();
	});
});
