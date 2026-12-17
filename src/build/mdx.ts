import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { angularSvgSelector } from './svgComponent';

/* MDX, compiled for the framework that renders it.
 *
 * React gets @mdx-js/mdx's own output: MDX is JSX, and React is what it was
 * written for. Svelte, Vue and Angular get a component in their own
 * language, written from the same parse: the markdown becomes template
 * markup, `{expression}` becomes that framework's interpolation, `<Chart />`
 * that framework's component use, and `import`/`export` lines its script.
 * Each one is then compiled by the framework's own compiler like any file
 * of its kind, so an MDX page is a page like the others there.
 *
 * `props` in an expression is the page's props (React, Svelte, Vue) or its
 * request context (Angular). Front matter (`---` YAML at the top) is
 * exported as `frontmatter`. */

export type MdxFramework = 'angular' | 'react' | 'svelte' | 'vue';

type EstreeNode = {
	[key: string]: unknown;
	end?: number;
	start?: number;
	type: string;
};

type MdxAttribute = {
	name?: string;
	type: string;
	value?: string | null | { type: string; value: string };
};

type MdxNode = {
	attributes?: MdxAttribute[];
	children?: MdxNode[];
	estree?: EstreeNode;
	name?: string | null;
	properties?: Record<string, unknown>;
	tagName?: string;
	type: string;
	value?: string;
};

type Parsed = {
	/* The ESM statements, in order, as written. */
	esm: { node: EstreeNode; text: string }[];
	nodes: MdxNode[];
	source: string;
};

type TemplateContext = {
	/* Components the markup uses, by the name it uses them under. */
	components: Set<string>;
	file: string;
	/* Imported names and where from, to find an Angular selector. */
	imports: Map<string, string>;
	usesOutlet: boolean;
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const COMPONENT_NAME = /^[A-Z]|\./;
const VOID_ELEMENTS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'source',
	'track',
	'wbr'
]);
const PROPERTY_ATTRIBUTES: Record<string, string> = {
	acceptCharset: 'accept-charset',
	className: 'class',
	htmlFor: 'for',
	httpEquiv: 'http-equiv'
};

/** An MDX file this compiler cannot write for a framework, naming it. */
export class MdxError extends Error {
	constructor(file: string, message: string) {
		super(`${relative(process.cwd(), file)}: ${message}`);
		this.name = 'MdxError';
	}
}

/** Front matter becomes `export const frontmatter = {…}`, on the lines the
 *  YAML held, so every position after it is unchanged. */
export const withFrontmatterExport = (source: string) => {
	const match = FRONTMATTER.exec(source);
	if (!match) return source;
	const [block = '', yaml = ''] = match;
	const data: unknown = Bun.YAML.parse(yaml) ?? {};
	const lines = block.split('\n').length - 1;
	const exported = `export const frontmatter = ${JSON.stringify(data)};`;

	return `${exported}${'\n'.repeat(Math.max(lines, 1))}${source.slice(block.length)}`;
};

const loadMdx = async () => {
	try {
		return await import('@mdx-js/mdx');
	} catch {
		throw new Error(
			'MDX files need @mdx-js/mdx: run `bun add -d @mdx-js/mdx`.'
		);
	}
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isEstree = (value: unknown): value is EstreeNode =>
	isRecord(value) && typeof value.type === 'string';

const toEstree = (value: unknown) => (isEstree(value) ? value : undefined);

const attributeValue = (raw: unknown) => {
	if (typeof raw === 'string' || raw === null) return raw;
	if (isRecord(raw) && typeof raw.value === 'string')
		return { type: String(raw.type), value: raw.value };

	return undefined;
};

const NO_ATTRIBUTES: MdxAttribute[] = [];
const NO_NODES: MdxNode[] = [];

const toAttribute = (value: unknown) => {
	if (!isRecord(value) || typeof value.type !== 'string')
		return NO_ATTRIBUTES;
	const attribute: MdxAttribute = {
		name: typeof value.name === 'string' ? value.name : undefined,
		type: value.type,
		value: attributeValue(value.value)
	};

	return [attribute];
};

/* The node walk is recursive, so its type is written once here. */
type ToNode = (value: unknown) => MdxNode[];

const toNode: ToNode = (value) => {
	if (!isRecord(value) || typeof value.type !== 'string') return NO_NODES;
	const data = isRecord(value.data) ? value.data : undefined;
	const node: MdxNode = {
		attributes: Array.isArray(value.attributes)
			? value.attributes.flatMap(toAttribute)
			: undefined,
		children: Array.isArray(value.children)
			? value.children.flatMap(toNode)
			: undefined,
		estree: toEstree(data?.estree),
		name:
			typeof value.name === 'string' || value.name === null
				? value.name
				: undefined,
		properties: isRecord(value.properties) ? value.properties : undefined,
		tagName: typeof value.tagName === 'string' ? value.tagName : undefined,
		type: value.type,
		value: typeof value.value === 'string' ? value.value : undefined
	};

	return [node];
};

/** The MDX as HTML-stage nodes (MDX's own nodes kept), and its ESM. */
const parseMdx = async (file: string, text: string): Promise<Parsed> => {
	const { createProcessor } = await loadMdx();
	const source = withFrontmatterExport(text);
	let tree: unknown;
	// A copy: compiling goes on to turn the expressions' JSX into calls,
	// in place, and an expression with JSX must still read as one here.
	const capture = () => (root: unknown) => {
		tree = structuredClone(root);
	};
	const processor = createProcessor({ rehypePlugins: [capture] });
	await processor.process({ path: file, value: source });
	const [root] = toNode(tree);
	const nodes = root?.children ?? [];
	const esm = nodes
		.filter((node) => node.type === 'mdxjsEsm')
		.flatMap((node) => {
			const body = node.estree?.body;

			return Array.isArray(body) ? body.flatMap(toEstreeList) : [];
		})
		.map((node) => ({
			node,
			text: source.slice(node.start ?? 0, node.end ?? 0)
		}));

	return { esm, nodes, source };
};

const toEstreeList = (value: unknown) => {
	const node = toEstree(value);

	return node ? [node] : [];
};

const walkEstree = (value: unknown, visit: (node: EstreeNode) => void) => {
	if (Array.isArray(value)) {
		value.forEach((item) => walkEstree(item, visit));

		return;
	}
	const node = toEstree(value);
	if (!node) return;
	visit(node);
	Object.entries(node).forEach(([key, child]) => {
		if (key !== 'loc' && key !== 'range') walkEstree(child, visit);
	});
};

const hasJsx = (estree: EstreeNode | undefined) => {
	let found = false;
	walkEstree(estree, (node) => {
		if (node.type.startsWith('JSX')) found = true;
	});

	return found;
};

const identifierNames = (pattern: unknown) => {
	const names: string[] = [];
	walkEstree(pattern, (node) => {
		if (node.type === 'Identifier' && typeof node.name === 'string')
			names.push(node.name);
	});

	return names;
};

/* Names a statement brings into scope, for Angular's class fields. The
 * generated component imports `Component` itself (the Angular pipeline
 * reads `@Component(` as written), so the MDX must not. */
const NO_NAMES: string[] = [];

const declaredNames = (statement: EstreeNode) => {
	const inner =
		statement.type === 'ExportNamedDeclaration'
			? toEstree(statement.declaration)
			: statement;
	if (statement.type === 'ImportDeclaration')
		return (Array.isArray(statement.specifiers) ? statement.specifiers : [])
			.map((specifier) =>
				isRecord(specifier) && isRecord(specifier.local)
					? specifier.local.name
					: undefined
			)
			.filter((name): name is string => typeof name === 'string');
	if (!inner) return NO_NAMES;
	if (inner.type === 'VariableDeclaration')
		return (Array.isArray(inner.declarations) ? inner.declarations : [])
			.map((declaration) =>
				isRecord(declaration) ? declaration.id : undefined
			)
			.flatMap(identifierNames);
	if (
		(inner.type === 'FunctionDeclaration' ||
			inner.type === 'ClassDeclaration') &&
		isRecord(inner.id) &&
		typeof inner.id.name === 'string'
	)
		return [inner.id.name];

	return NO_NAMES;
};

const importSources = (parsed: Parsed) => {
	const sources = new Map<string, string>();
	parsed.esm
		.filter(({ node }) => node.type === 'ImportDeclaration')
		.forEach(({ node }) => {
			const from = isRecord(node.source) ? node.source.value : undefined;
			if (typeof from !== 'string') return;
			declaredNames(node).forEach((name) => sources.set(name, from));
		});

	return sources;
};

const escapeText = (text: string, framework: MdxFramework) => {
	const escaped = text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/\{/g, '&#123;')
		.replace(/\}/g, '&#125;');

	return framework === 'angular' ? escaped.replace(/@/g, '&#64;') : escaped;
};

const escapeAttribute = (text: string, framework: MdxFramework) =>
	escapeText(text, framework).replace(/"/g, '&quot;');

/* An expression inside a double-quoted attribute (Vue, Angular): both
 * decode entities there before reading it. */
const quoteExpression = (expression: string) =>
	expression.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const propertyAttribute = (name: string) =>
	PROPERTY_ATTRIBUTES[name] ??
	(/^(?:data|aria)[A-Z]/.test(name)
		? name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
		: name.toLowerCase());

const elementAttributes = (
	properties: Record<string, unknown> | undefined,
	framework: MdxFramework
) =>
	Object.entries(properties ?? {}).flatMap(([name, value]) => {
		if (value === false || value === null || value === undefined) return [];
		const attribute = propertyAttribute(name);
		if (value === true) return [attribute];
		const text = Array.isArray(value) ? value.join(' ') : String(value);

		return [`${attribute}="${escapeAttribute(text, framework)}"`];
	});

const jsxAttributeName = (name: string, component: boolean) =>
	component ? name : (PROPERTY_ATTRIBUTES[name] ?? name);

const jsxAttribute = (
	attribute: MdxAttribute,
	component: boolean,
	framework: MdxFramework,
	context: TemplateContext
) => {
	const { value } = attribute;
	if (attribute.type === 'mdxJsxExpressionAttribute') {
		const spread = (typeof value === 'string' ? value : '')
			.replace(/^\s*\.\.\./, '')
			.trim();
		if (framework === 'svelte') return `{...${spread}}`;
		if (framework === 'vue') return `v-bind="${quoteExpression(spread)}"`;
		throw new MdxError(
			context.file,
			`spread attributes ({...${spread}}) have no Angular counterpart; pass each one.`
		);
	}
	const name = jsxAttributeName(attribute.name ?? '', component);
	if (value === null || value === undefined) {
		if (!component) return name;
		if (framework === 'svelte') return `${name}={true}`;
		if (framework === 'vue') return `:${name}="true"`;

		return `[${name}]="true"`;
	}
	if (typeof value === 'string')
		return `${name}="${escapeAttribute(value, framework)}"`;
	const expression = value.value;
	if (framework === 'svelte') return `${name}={${expression}}`;
	if (framework === 'vue') return `:${name}="${quoteExpression(expression)}"`;
	const binding =
		component || name === 'class' || name === 'style'
			? name
			: `attr.${name}`;

	return `[${binding}]="${quoteExpression(expression)}"`;
};

/* `message.mdx` is `<message-mdx>` in an Angular template, as an SVG
 * imported `?component` is `<logo-svg>`. */
export const mdxSelector = (file: string) => {
	const stem = basename(file)
		.replace(/\.mdx?$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

	return /^[a-z]/.test(stem) ? `${stem}-mdx` : `mdx-${stem || 'content'}`;
};

const SELECTOR = /selector\s*:\s*['"`]([a-z][\w-]*)['"`]/;
const SCRIPT_EXTENSIONS = ['', '.ts', '.js', '/index.ts', '/index.js'];

/* The element an imported Angular component is written as: its own
 * `selector`, read from its source. */
const angularSelectorOf = (specifier: string, file: string) => {
	if (!specifier.startsWith('.')) return undefined;
	const [path = ''] = specifier.split('?');
	const target = resolve(dirname(file), path);
	if (specifier.endsWith('.svg?component')) return angularSvgSelector(target);
	if (/\.mdx?$/.test(path)) return mdxSelector(target);
	const found = SCRIPT_EXTENSIONS.map(
		(extension) => `${target}${extension}`
	).find((candidate) => existsSync(candidate) && !candidate.endsWith('/'));
	if (!found) return undefined;

	return SELECTOR.exec(readFileSync(found, 'utf-8'))?.[1];
};

/* Rendering is recursive, so its types are written once here. */
type RenderNode = (
	node: MdxNode,
	framework: MdxFramework,
	context: TemplateContext
) => string;
type RenderChildren = (
	nodes: MdxNode[] | undefined,
	framework: MdxFramework,
	context: TemplateContext
) => string;

const renderChildren: RenderChildren = (nodes, framework, context) =>
	(nodes ?? []).map((node) => renderNode(node, framework, context)).join('');

const renderExpression = (
	node: MdxNode,
	framework: MdxFramework,
	context: TemplateContext
) => {
	const body = node.estree?.body;
	if (!Array.isArray(body) || body.length === 0) return '';
	if (hasJsx(node.estree))
		throw new MdxError(
			context.file,
			`JSX inside an expression ({${(node.value ?? '').trim()}}) is React-only; write it as markup.`
		);
	const expression = (node.value ?? '').trim();

	return framework === 'svelte' ? `{${expression}}` : `{{ ${expression} }}`;
};

/* An input given through `ngComponentOutlet`, as an expression. */
const outletInput = (value: MdxAttribute['value']) => {
	if (value === null || value === undefined) return 'true';
	if (typeof value === 'string') return JSON.stringify(value);

	return value.value;
};

const renderComponent = (
	node: MdxNode,
	name: string,
	framework: MdxFramework,
	context: TemplateContext
) => {
	const [root = name] = name.split('.');
	context.components.add(root);
	const children = renderChildren(node.children, framework, context);
	if (framework !== 'angular') {
		const attributes = (node.attributes ?? []).map((attribute) =>
			jsxAttribute(attribute, true, framework, context)
		);
		const open = [name, ...attributes].join(' ');

		return children ? `<${open}>${children}</${name}>` : `<${open} />`;
	}
	const from = context.imports.get(root);
	const selector =
		name === root && from
			? angularSelectorOf(from, context.file)
			: undefined;
	const attributes = (node.attributes ?? []).map((attribute) =>
		jsxAttribute(attribute, true, framework, context)
	);
	if (selector)
		return `<${[selector, ...attributes].join(' ')}>${children}</${selector}>`;
	if (children)
		throw new MdxError(
			context.file,
			`<${name}> has children, but its Angular selector could not be read; import the component from its own file.`
		);
	context.usesOutlet = true;
	const inputs = (node.attributes ?? [])
		.map(
			(attribute) =>
				`${JSON.stringify(attribute.name ?? '')}: ${outletInput(attribute.value)}`
		)
		.join(', ');
	const outlet = inputs ? `${name}; inputs: { ${inputs} }` : name;

	return `<ng-container *ngComponentOutlet="${quoteExpression(outlet)}" />`;
};

const renderJsxElement = (
	node: MdxNode,
	framework: MdxFramework,
	context: TemplateContext
) => {
	const name = node.name ?? '';
	if (!name) return renderChildren(node.children, framework, context);
	if (COMPONENT_NAME.test(name))
		return renderComponent(node, name, framework, context);
	const attributes = (node.attributes ?? []).map((attribute) =>
		jsxAttribute(attribute, false, framework, context)
	);
	const open = [name, ...attributes].join(' ');
	if (VOID_ELEMENTS.has(name)) return `<${open} />`;

	return `<${open}>${renderChildren(node.children, framework, context)}</${name}>`;
};

const renderNode: RenderNode = (node, framework, context) => {
	switch (node.type) {
		case 'text':
			return escapeText(node.value ?? '', framework);
		case 'element': {
			const tag = node.tagName ?? 'div';
			const open = [
				tag,
				...elementAttributes(node.properties, framework)
			].join(' ');
			if (VOID_ELEMENTS.has(tag)) return `<${open} />`;

			return `<${open}>${renderChildren(node.children, framework, context)}</${tag}>`;
		}
		case 'mdxFlowExpression':
		case 'mdxTextExpression':
			return renderExpression(node, framework, context);
		case 'mdxJsxFlowElement':
		case 'mdxJsxTextElement':
			return renderJsxElement(node, framework, context);
		default:
			return '';
	}
};

const rejectDefaultExport = (parsed: Parsed, file: string) => {
	const found = parsed.esm.find(
		({ node }) => node.type === 'ExportDefaultDeclaration'
	);
	if (found)
		throw new MdxError(
			file,
			'`export default` (an MDX layout) is React-only; use a route layout.'
		);
};

const template = (parsed: Parsed, framework: MdxFramework, file: string) => {
	const context: TemplateContext = {
		components: new Set(),
		file,
		imports: importSources(parsed),
		usesOutlet: false
	};
	const markup = renderChildren(parsed.nodes, framework, context).trim();

	return { context, markup };
};

const svelteSource = (parsed: Parsed, file: string) => {
	rejectDefaultExport(parsed, file);
	const { markup } = template(parsed, 'svelte', file);
	const esm = parsed.esm.map(({ text }) => text).join('\n');

	return [
		...(esm ? [`<script module>\n${esm}\n</script>`] : []),
		'<script>\n\tlet props = $props();\n</script>',
		markup,
		''
	].join('\n');
};

const vueSource = (parsed: Parsed, file: string) => {
	rejectDefaultExport(parsed, file);
	const { markup } = template(parsed, 'vue', file);
	const esm = parsed.esm.map(({ text }) => text).join('\n');

	return [
		...(esm ? [`<script>\n${esm}\n</script>`] : []),
		"<script setup>\nimport { useAttrs } from 'vue';\ndefineOptions({ inheritAttrs: false });\nconst props = useAttrs();\n</script>",
		`<template>${markup}</template>`,
		''
	].join('\n');
};

const angularSource = (parsed: Parsed, file: string) => {
	rejectDefaultExport(parsed, file);
	const { context, markup } = template(parsed, 'angular', file);
	const declared = parsed.esm.flatMap(({ node }) => declaredNames(node));
	const fields = [...new Set(declared)]
		.filter((name) => name !== 'props')
		.map((name) => `\tprotected readonly ${name} = ${name};`);
	const imports = [...context.components].filter(
		(name) =>
			context.imports.has(name) &&
			angularSelectorOf(context.imports.get(name) ?? '', file) !==
				undefined
	);
	const decoratorImports = [
		...imports,
		...(context.usesOutlet ? ['NgComponentOutlet'] : [])
	];

	return [
		"import { Component, inject as __mdxInject, REQUEST_CONTEXT as __MDX_REQUEST_CONTEXT } from '@angular/core';",
		...(context.usesOutlet
			? ["import { NgComponentOutlet } from '@angular/common';"]
			: []),
		...parsed.esm.map(({ text }) => text),
		'',
		'@Component({',
		`\timports: [${decoratorImports.join(', ')}],`,
		`\tselector: ${JSON.stringify(mdxSelector(file))},`,
		'\tstandalone: true,',
		`\ttemplate: ${JSON.stringify(markup)}`,
		'})',
		'class MDXContent {',
		...fields,
		'\tprotected readonly props: Record<string, any> =',
		'\t\t(__mdxInject(__MDX_REQUEST_CONTEXT, { optional: true }) as Record<string, any> | null) ?? {};',
		'}',
		'',
		'export default MDXContent;',
		''
	].join('\n');
};

/* `mdx-components.tsx` (Next's convention) supplies the components React
 * MDX renders its elements with. */
const MDX_COMPONENTS = ['tsx', 'ts', 'jsx', 'js'].flatMap((extension) => [
	`mdx-components.${extension}`,
	`src/mdx-components.${extension}`
]);

/** The project's `mdx-components` file, if it has one. */
export const mdxComponentsFile = (root = process.cwd()) =>
	MDX_COMPONENTS.map((path) => resolve(root, path)).find((path) =>
		existsSync(path)
	);

const reactSource = async (file: string, text: string) => {
	const { compile } = await loadMdx();
	const provider = mdxComponentsFile();
	const compiled = await compile(
		{ path: file, value: withFrontmatterExport(text) },
		{
			development: false,
			jsxImportSource: 'react',
			providerImportSource: provider
		}
	);

	return String(compiled.value);
};

/** An MDX file as a component of `framework`, in that framework's source
 *  language: JavaScript for React, a `.svelte` component for Svelte, a
 *  `.vue` SFC for Vue, and a standalone component's TypeScript for
 *  Angular. Its default export is the content. */
export const mdxSource = async (
	file: string,
	text: string,
	framework: MdxFramework
) => {
	if (framework === 'react') return reactSource(file, text);
	const parsed = await parseMdx(file, text);
	if (framework === 'svelte') return svelteSource(parsed, file);
	if (framework === 'vue') return vueSource(parsed, file);

	return angularSource(parsed, file);
};
