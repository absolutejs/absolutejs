/* `styled-jsx/css` for a converted app. Next compiles these tagged
 * templates with a Babel plugin that scopes them to the component; Bun runs
 * no Babel, so here they are the CSS text, unscoped, the way a converted
 * `<style jsx>` is a plain `<style>`: `<style>{css`…`}</style>` and
 * `<style>{globalStyles}</style>` apply to the whole page. */

import { createElement } from 'react';

const cssText = (strings: TemplateStringsArray, values: unknown[]) =>
	strings.reduce(
		(text, part, index) =>
			`${text}${part}${index < values.length ? String(values[index]) : ''}`,
		''
	);

const css = (strings: TemplateStringsArray, ...values: unknown[]) =>
	cssText(strings, values);

/** `css.global`: global already, as every rule is here. */
css.global = (strings: TemplateStringsArray, ...values: unknown[]) =>
	cssText(strings, values);

/** `css.resolve`: no class to scope with, so `className` is empty and
 *  `styles` is the rules as a `<style>` element. */
css.resolve = (strings: TemplateStringsArray, ...values: unknown[]) => ({
	className: '',
	styles: createElement('style', {
		dangerouslySetInnerHTML: { __html: cssText(strings, values) }
	})
});

export default css;
export const { global, resolve } = css;
