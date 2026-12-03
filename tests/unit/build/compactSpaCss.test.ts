import { expect, test } from 'bun:test';
import {
	canCombineSpaCss,
	compactSpaCss
} from '../../../src/build/compactSpaCss';

test('keeps last identical qualified rule and intervening cascade order', () => {
	const a = '.value { color: red; }';
	const b = '.value { color: blue; }';
	expect(compactSpaCss([a, b, a].join('\n')).trim()).toBe([b, a].join('\n'));
});

test('preserves at-rules, nested layer registration, conditions and distinct scopes', () => {
	for (const rule of [
		'@layer first;',
		'@layer first { .a { color:red } }',
		'@media (width > 1px) { .a { color:red } }',
		'.a { @layer first { color:red } }',
		'@font-face { font-family: test; src: url(test.woff) }'
	]) {
		const css = `${rule}\n.a { color:blue }\n${rule}`;
		expect(compactSpaCss(css)).toBe(css);
	}
	const scoped = '.a[data-v-a] { color:red }\n.a[data-v-b] { color:red }';
	expect(compactSpaCss(scoped)).toBe(scoped);
});

test('does not cross import or namespace barriers or reject valid string values', () => {
	for (const boundary of [
		'@import "a.css";',
		'@namespace svg url(http://example.com/svg);',
		String.raw`@l\61yer one;`
	]) {
		const css = `.a { color:red }\n${boundary}\n.a { color:red }`;
		expect(compactSpaCss(css)).toBe(css);
		expect(canCombineSpaCss([css])).toBe(false);
	}
	expect(canCombineSpaCss(['.a::after { content: "@namespace };" }'])).toBe(
		true
	);
});

test('malformed input is preserved, not partially optimized', () => {
	const css = '.a { color:red;';
	expect(compactSpaCss(css)).toBe(css);
	expect(canCombineSpaCss([css])).toBe(false);
});
