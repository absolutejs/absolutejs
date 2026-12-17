import { readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { loadVueCompiler } from '../utils/vueCompiler';
import { type MdxFramework, mdxSelector, mdxSource } from './mdx';
import {
	declarationType,
	type SvgComponentDirectories,
	svgComponentFrameworkOf,
	type SvgDeclarationTarget
} from './svgComponentModule';

/* Where an `.mdx` import is compiled for, and the module it becomes there.
 * The framework of the importing file decides, as for an SVG imported
 * `?component`; an MDX file a framework's own compiler reaches (a Svelte
 * or Vue page, an Angular one) never comes here. */

const FRAMEWORKS: readonly MdxFramework[] = [
	'angular',
	'react',
	'svelte',
	'vue'
];

const MDX_MODULE_PATH =
	/^(.*\.mdx)\?mdx=(angular|react|svelte|vue)(?:&v=[a-z0-9]+)?$/i;

/** An `.mdx` import, as written. */
export const MDX_IMPORT = /\.mdx$/i;

/** An `.mdx` import resolved for a framework. */
export const MDX_MODULE =
	/\.mdx\?mdx=(?:angular|react|svelte|vue)(?:&v=[a-z0-9]+)?$/i;

const isFramework = (value: string | undefined): value is MdxFramework =>
	value !== undefined && FRAMEWORKS.some((framework) => framework === value);

const isWithin = (directory: string, path: string) => {
	const rel = relative(resolve(directory), path);

	return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

/** The framework an MDX file is compiled for: its importer's, else the
 *  framework directory it lives in, else React (MDX is JSX). */
export const mdxFrameworkOf = (
	importer: string,
	file: string,
	directories: SvgComponentDirectories = {},
	onlyFramework?: MdxFramework
) =>
	svgComponentFrameworkOf(importer, directories) ??
	FRAMEWORKS.find((framework) => {
		const directory = directories[framework];

		return directory !== undefined && isWithin(directory, file);
	}) ??
	onlyFramework ??
	'react';

/** The path an `.mdx` import resolves to: the file, with the framework, so
 *  two frameworks importing one file get two modules. */
export const mdxModulePath = (file: string, framework: MdxFramework) =>
	`${file}?mdx=${framework}`;

/** The path a module the server's runtime imports resolves to: the file's
 *  content is in it, so an importer re-run after an edit (backend HMR)
 *  imports the new content rather than the module Bun already holds. */
export const mdxRuntimeModulePath = (file: string, framework: MdxFramework) => {
	let version = 'missing';
	try {
		version = Bun.hash(readFileSync(file)).toString(36);
	} catch {
		// A missing file fails in the load, with its own error.
	}

	return `${mdxModulePath(file, framework)}&v=${version}`;
};

/** The file and framework a resolved `.mdx` path names. */
export const parseMdxModulePath = (path: string) => {
	const [, file, framework] = MDX_MODULE_PATH.exec(path) ?? [];
	if (file === undefined || !isFramework(framework)) return undefined;

	return { file, framework };
};

const vueModule = async (file: string, source: string) => {
	const compiler = await loadVueCompiler();
	const { descriptor } = compiler.parse(source, { filename: file });
	const id = Bun.hash(file).toString(36);

	return compiler.compileScript(descriptor, { id, inlineTemplate: true })
		.content;
};

/** The module an MDX file is as a component of `framework`, with the
 *  loader that reads it: the server's form when `server`. */
export const mdxModule = async (
	file: string,
	framework: MdxFramework,
	server: boolean
) => {
	const text = readFileSync(file, 'utf-8');
	const source = await mdxSource(file, text, framework);
	if (framework === 'react')
		return { contents: source, loader: 'js' } as const;
	if (framework === 'angular')
		return { contents: source, loader: 'ts' } as const;
	if (framework === 'vue')
		return {
			contents: await vueModule(file, source),
			loader: 'js'
		} as const;
	const { compile } = await import('svelte/compiler');

	return {
		contents: compile(source, {
			filename: file,
			generate: server ? 'server' : 'client'
		}).js.code,
		loader: 'js'
	} as const;
};

const MDX_PROPS = 'Record<string, unknown>';
const FRONTMATTER_DECLARATION =
	'\texport const frontmatter: Record<string, unknown>;\n';

const mdxDeclarationBody = (type: MdxFramework, fileName: string) => {
	if (type === 'angular')
		return `\timport * as i0 from '@angular/core';\n\tclass MDXContent {\n\t\tstatic ɵfac: i0.ɵɵFactoryDeclaration<MDXContent, never>;\n\t\tstatic ɵcmp: i0.ɵɵComponentDeclaration<MDXContent, ${JSON.stringify(mdxSelector(fileName))}, never, {}, {}, never, never, true, never>;\n\t}\n\texport default MDXContent;\n`;
	/* A class component's type, so it is also an Angular `Type` in a
	 * component's `imports`: the plain checker reads both. */
	if (type === 'react')
		return `\tconst component: new (props: ${MDX_PROPS}) => import('react').Component<${MDX_PROPS}>;\n\texport default component;\n`;
	if (type === 'svelte')
		return `\tconst component: import('svelte').Component<${MDX_PROPS}>;\n\texport default component;\n`;

	return `\tconst component: import('vue').FunctionalComponent<${MDX_PROPS}>;\n\texport default component;\n`;
};

/** Type declarations for a project's `.mdx` imports, for one checker: one
 *  per file name, the importing framework's component (Angular's with
 *  its `<name>-mdx` selector), and its `frontmatter`. */
export const mdxDeclarations = (
	imports: ReadonlyMap<string, ReadonlySet<MdxFramework>>,
	target: SvgDeclarationTarget
) =>
	[...imports]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(
			([fileName, frameworks]) =>
				`declare module ${JSON.stringify(`*/${fileName}`)} {\n${mdxDeclarationBody(declarationType(frameworks, target), fileName)}${FRONTMATTER_DECLARATION}}\n`
		)
		.join('\n');

const MDX_IMPORT_SPECIFIER = /(?:from|import)\s*\(?\s*["']([^"']+\.mdx)["']/g;

/** The `.mdx` imports in `source`, by file name. */
export const mdxImportsIn = (source: string) =>
	[...source.matchAll(MDX_IMPORT_SPECIFIER)]
		.map(([, spec]) => spec)
		.filter((spec): spec is string => spec !== undefined)
		.map((spec) => basename(spec));
