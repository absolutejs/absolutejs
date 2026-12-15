/* `next/font` for a converted app.
 *
 * The converter turns `import { Inter } from 'next/font/google'` into
 * `const Inter = googleFontFamily('Inter')`, and a `localFont({ src })`
 * call's files into `/next-fonts/…` in the public directory. Each call
 * returns what Next's does (`className`, `variable`, `style`) and records
 * its stylesheet; `<NextFonts />`, which `withNextPage` renders, writes
 * them, and React 19 hoists them into the document head. */

import { createElement, Fragment } from 'react';

type FontOptions = {
	display?: string;
	fallback?: string[];
	style?: string | string[];
	subsets?: string[];
	variable?: string;
	weight?: string | string[];
};
type LocalSource = string | { path: string; style?: string; weight?: string };
type LocalOptions = Omit<FontOptions, 'subsets'> & {
	src: LocalSource | LocalSource[];
};

export type NextFont = {
	className: string;
	style: { fontFamily: string; fontStyle?: string; fontWeight?: number };
	variable: string;
};

const registry = new Map<string, { css: string; href?: string }>();

const slug = (family: string) =>
	family.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const register = (
	id: string,
	family: string,
	fallback: string[],
	variable: string | undefined,
	css: string,
	href?: string
): NextFont => {
	const stack = [`'${family}'`, ...fallback].join(', ');
	const className = `__nf-${id}`;
	const variableClass = `__nfv-${id}`;
	const rules = [
		css,
		`.${className}{font-family:${stack}}`,
		variable ? `.${variableClass}{${variable}:${stack}}` : ''
	]
		.filter(Boolean)
		.join('\n');
	registry.set(id, { css: rules, href });

	return {
		className,
		style: { fontFamily: stack },
		variable: variable ? variableClass : className
	};
};

/** One Google font family, called the way `next/font/google` exports are. */
export const googleFontFamily =
	(family: string) =>
	(options: FontOptions = {}) => {
		const weights = options.weight
			? [options.weight].flat()
			: ['300', '400', '500', '600', '700'];
		const italic = [options.style ?? []].flat().includes('italic');
		const variants = italic
			? weights.flatMap((weight) => [weight, `${weight}italic`])
			: weights;
		const href = `https://fonts.googleapis.com/css?family=${encodeURIComponent(family).replace(/%20/g, '+')}:${variants.join(',')}&display=${options.display ?? 'swap'}`;

		return register(
			slug(family),
			family,
			options.fallback ?? ['system-ui', 'sans-serif'],
			options.variable,
			'',
			href
		);
	};

const fontFormat = (path: string) => {
	if (/\.woff2$/.test(path)) return 'woff2';
	if (/\.woff$/.test(path)) return 'woff';
	if (/\.otf$/.test(path)) return 'opentype';

	return 'truetype';
};

/** `next/font/local`: `src` already points at the public copies. */
export const localFont = (options: LocalOptions) => {
	const sources = [options.src]
		.flat()
		.map((source) =>
			typeof source === 'string' ? { path: source } : source
		);
	const family = `local-${slug(sources[0]?.path.replace(/^.*\//, '').replace(/\.[^.]+$/, '') ?? 'font')}`;
	const faces = sources
		.map((source) => {
			const format = fontFormat(source.path);
			const weight = source.weight ?? [options.weight].flat()[0];

			return `@font-face{font-family:'${family}';src:url('${source.path}') format('${format}');font-display:${options.display ?? 'swap'}${weight ? `;font-weight:${weight}` : ''}${source.style ? `;font-style:${source.style}` : ''}}`;
		})
		.join('\n');

	return register(
		family,
		family,
		options.fallback ?? ['system-ui', 'sans-serif'],
		options.variable,
		faces
	);
};

/** The stylesheets of every font the app has called. */
export const NextFonts = () =>
	createElement(
		Fragment,
		null,
		...[...registry].flatMap(([id, { css, href }]) => [
			...(href
				? [
						createElement('link', {
							href,
							key: `${id}-link`,
							precedence: 'default',
							rel: 'stylesheet'
						})
					]
				: []),
			createElement(
				'style',
				{
					href: `next-font-${id}`,
					key: `${id}-style`,
					precedence: 'default'
				},
				css
			)
		])
	);
