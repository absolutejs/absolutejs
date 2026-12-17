/* `import Logo from './logo.svg?component'`: the SVG as a component of the
 * importing file's framework, as `@svgr` gives a Next app. A plain
 * `./logo.svg` stays the file's URL.
 *
 * Every framework renders the same thing: the file's `<svg>` with its own
 * attributes, the caller's attributes over them (classes joined), and the
 * file's contents inside. The contents go in as markup rather than as
 * elements, so a file of any size costs one string. */

export type SvgFramework = 'angular' | 'react' | 'svelte' | 'vue';

export type ParsedSvg = {
	attributes: Record<string, string>;
	inner: string;
};

export const SVG_COMPONENT_QUERY = '?component';

const ATTRIBUTE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

const decodeEntities = (value: string) =>
	value
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');

const parseAttributes = (source: string) => {
	const attributes: Record<string, string> = {};
	for (const match of source.matchAll(ATTRIBUTE)) {
		const [, name = '', double, single, bare] = match;
		attributes[name] = decodeEntities(double ?? single ?? bare ?? '');
	}

	return attributes;
};

/** The root `<svg>`'s attributes and its contents. Comments, the XML
 *  declaration and a doctype before or inside it are dropped. */
export const parseSvg = (source: string): ParsedSvg => {
	const cleaned = source
		.replace(/<\?xml[\s\S]*?\?>/g, '')
		.replace(/<!DOCTYPE[\s\S]*?>/gi, '')
		.replace(/<!--[\s\S]*?-->/g, '');
	const open = /<svg\b([^>]*?)(\/?)>/i.exec(cleaned);
	if (!open) throw new Error('not an SVG: no <svg> element');
	const [tag, attributeSource = '', selfClosing] = open;
	const start = open.index + tag.length;
	const end = cleaned.toLowerCase().lastIndexOf('</svg>');

	return {
		attributes: parseAttributes(attributeSource),
		inner:
			selfClosing === '/' || end < start
				? ''
				: cleaned.slice(start, end).trim()
	};
};

/* React's names for SVG attributes: camelCase, but for `data-`/`aria-`,
 * with the namespaced few spelled as React spells them. */
const REACT_NAMES: Record<string, string> = {
	class: 'className',
	for: 'htmlFor',
	'xlink:href': 'xlinkHref',
	'xml:lang': 'xmlLang',
	'xml:space': 'xmlSpace',
	'xmlns:xlink': 'xmlnsXlink'
};

const reactName = (name: string) =>
	REACT_NAMES[name] ??
	(/^(?:data|aria)-/.test(name)
		? name
		: name.replace(/[-:]([a-z])/g, (_match, letter: string) =>
				letter.toUpperCase()
			));

const styleObject = (css: string) =>
	Object.fromEntries(
		css
			.split(';')
			.map((declaration) => declaration.split(':'))
			.filter(([property, value]) => property?.trim() && value?.trim())
			.map(([property = '', ...value]) => [
				property.trim().startsWith('--')
					? property.trim()
					: property
							.trim()
							.replace(/-([a-z])/g, (_match, letter: string) =>
								letter.toUpperCase()
							),
				value.join(':').trim()
			])
	);

const reactAttributes = (attributes: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(attributes).map(([name, value]) =>
			name === 'style'
				? ['style', styleObject(value)]
				: [reactName(name), value]
		)
	);

const json = (value: unknown) => JSON.stringify(value);

const reactModule = ({
	attributes,
	inner
}: ParsedSvg) => `import { createElement } from 'react';
const attributes = ${json(reactAttributes(attributes))};
const inner = ${json(inner)};
export default function SvgComponent({ children: _children, className, style, ...props }) {
	const classes = [attributes.className, className].filter(Boolean).join(' ');
	return createElement('svg', {
		...attributes,
		...props,
		...(classes ? { className: classes } : {}),
		...(style || attributes.style ? { style: { ...attributes.style, ...style } } : {}),
		dangerouslySetInnerHTML: { __html: inner }
	});
}
`;

const vueModule = ({
	attributes,
	inner
}: ParsedSvg) => `import { h } from 'vue';
const attributes = ${json(attributes)};
const inner = ${json(inner)};
const SvgComponent = (_props, { attrs }) =>
	h('svg', {
		...attributes,
		...attrs,
		class: [attributes.class, attrs.class],
		style: [attributes.style, attrs.style],
		innerHTML: inner
	});
SvgComponent.inheritAttrs = false;
export default SvgComponent;
`;

/** A Svelte 5 component, compiled where it is loaded. */
export const svelteSvgSource = ({ attributes, inner }: ParsedSvg) => `<script>
	const attributes = ${json(attributes)};
	const inner = ${json(inner)};
	let { class: className = undefined, ...rest } = $props();
</script>

<svg {...attributes} {...rest} class={[attributes.class, className].filter(Boolean).join(' ') || undefined}>{@html inner}</svg>
`;

/* Angular reads `{`, `}` and `@` in a template's text as its own syntax.
 * A `<style>` is raw text to it, read as written, so it is left alone. */
const escapeAngularText = (markup: string) =>
	markup
		.replace(/\{/g, '&#123;')
		.replace(/\}/g, '&#125;')
		.replace(/@/g, '&#64;');

const angularTemplateText = (markup: string) =>
	markup
		.split(/(<style\b[\s\S]*?<\/style>)/i)
		.map((part, index) =>
			index % 2 === 1 ? part : escapeAngularText(part)
		)
		.join('');

const escapeAttribute = (value: string) =>
	value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** A React component module: the `<svg>` with the caller's props over the
 *  file's attributes (`className` joined, `style` merged). */
export const reactSvgModule = reactModule;
/** A Vue functional component module: the `<svg>` with the caller's
 *  attributes over the file's (classes and styles joined). */
export const vueSvgModule = vueModule;
/** A standalone Angular component, partially compiled (the form Angular
 *  libraries publish), for the Angular linker to finish. Its host element
 *  is `<logo-svg>` for `logo.svg`, holding the `<svg>`. */
export const angularSvgModule = (
	{ attributes, inner }: ParsedSvg,
	fileName: string,
	angularVersion: string
) => {
	const open = Object.entries(attributes)
		.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
		.join('');
	const template = `<svg${open}>${angularTemplateText(inner)}</svg>`;

	return `import * as i0 from '@angular/core';
class SvgComponent {
	static ɵfac = i0.ɵɵngDeclareFactory({ minVersion: '12.0.0', version: ${json(angularVersion)}, ngImport: i0, type: SvgComponent, deps: [], target: i0.ɵɵFactoryTarget.Component });
	static ɵcmp = i0.ɵɵngDeclareComponent({ minVersion: '14.0.0', version: ${json(angularVersion)}, type: SvgComponent, isStandalone: true, selector: ${json(angularSvgSelector(fileName))}, ngImport: i0, template: ${json(template)}, isInline: true, changeDetection: i0.ChangeDetectionStrategy.OnPush });
}
export default SvgComponent;
`;
};
/** The element an Angular template writes for `logo.svg`: `<logo-svg>`. */
export const angularSvgSelector = (fileName: string) =>
	`${
		fileName
			.replace(/\.svg$/i, '')
			.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
			.replace(/[^A-Za-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.toLowerCase() || 'image'
	}-svg`;
