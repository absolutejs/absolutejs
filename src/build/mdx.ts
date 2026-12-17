import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';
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
 * What MDX writes in JSX becomes each framework's own construct: an
 * `export default` layout wraps the content (a Svelte snippet, a Vue slot,
 * Angular content projection); JSX inside an expression becomes Vue render
 * calls, or Svelte and Angular control flow (`cond && <X />`, a ternary,
 * `list.map((item) => <li />)`); a spread on an Angular element goes
 * through a small attribute directive, on an Angular component through
 * `ngComponentOutlet` inputs. An `mdx-components.ts` in the framework's
 * directory maps markdown's elements to components, as React's
 * `mdx-components.tsx` does.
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

/* A name the content can use as a component: imported by the MDX, or
 * supplied by `mdx-components.ts`. `from` is a specifier the generated
 * component can import. */
type ImportedName = { from: string; imported: string };

type TemplateContext = {
	/* Components the markup uses, by the name it uses them under. */
	components: Set<string>;
	file: string;
	framework: MdxFramework;
	/* Imported names and where from, to find an Angular selector. */
	imports: Map<string, ImportedName>;
	/* `mdx-components.ts`: an element's component, by tag. */
	mapping: Map<string, string>;
	/* Angular class members the template calls (spread inputs). */
	members: string[];
	/* Vue render functions for JSX inside expressions. */
	renders: string[];
	source: string;
	usesAttrs: boolean;
	usesOutlet: boolean;
};

type AngularSelector = { attribute?: string; tag: string };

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
const LAYOUT = 'MDXLayout';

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

const estreeList = (value: unknown) =>
	(Array.isArray(value) ? value : []).flatMap((item) => {
		const node = toEstree(item);

		return node ? [node] : [];
	});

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
		.flatMap((node) => estreeList(node.estree?.body))
		.map((node) => ({
			node,
			text: source.slice(node.start ?? 0, node.end ?? 0)
		}));

	return { esm, nodes, source };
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

const isJsx = (node: EstreeNode) =>
	node.type === 'JSXElement' || node.type === 'JSXFragment';

const hasJsx = (estree: unknown) => {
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

const nameOf = (value: unknown) => {
	if (!isRecord(value)) return undefined;
	if (typeof value.name === 'string') return value.name;
	if (typeof value.value === 'string') return value.value;

	return undefined;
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
		return estreeList(statement.specifiers)
			.map((specifier) => nameOf(specifier.local))
			.filter((name): name is string => typeof name === 'string');
	if (!inner) return NO_NAMES;
	if (inner.type === 'VariableDeclaration')
		return estreeList(inner.declarations)
			.map((declaration) => declaration.id)
			.flatMap(identifierNames);
	if (
		(inner.type === 'FunctionDeclaration' ||
			inner.type === 'ClassDeclaration') &&
		typeof nameOf(inner.id) === 'string'
	)
		return [nameOf(inner.id) ?? ''];

	return NO_NAMES;
};

const importedNameOf = (specifier: EstreeNode) => {
	if (specifier.type === 'ImportDefaultSpecifier') return 'default';
	if (specifier.type === 'ImportNamespaceSpecifier') return '*';

	return nameOf(specifier.imported) ?? nameOf(specifier.local) ?? '';
};

const importSources = (parsed: Parsed) => {
	const sources = new Map<string, ImportedName>();
	parsed.esm
		.filter(({ node }) => node.type === 'ImportDeclaration')
		.forEach(({ node }) => {
			const from = isRecord(node.source) ? node.source.value : undefined;
			if (typeof from !== 'string') return;
			estreeList(node.specifiers).forEach((specifier) => {
				const local = nameOf(specifier.local);
				if (local)
					sources.set(local, {
						from,
						imported: importedNameOf(specifier)
					});
			});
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

const attributeText = (value: unknown) =>
	Array.isArray(value) ? value.join(' ') : String(value);

/* A markdown element's properties as the attributes a component is given
 * (`mdx-components.ts`): strings, as React MDX passes them. */
const propertiesAsAttributes = (
	properties: Record<string, unknown> | undefined
) =>
	Object.entries(properties ?? {}).flatMap(([name, value]) => {
		if (value === false || value === null || value === undefined) return [];
		const attribute: MdxAttribute = {
			name,
			type: 'mdxJsxAttribute',
			value: value === true ? null : attributeText(value)
		};

		return [attribute];
	});

const jsxAttributeName = (name: string, component: boolean) =>
	component ? name : (PROPERTY_ATTRIBUTES[name] ?? name);

const isSpread = (attribute: MdxAttribute) =>
	attribute.type === 'mdxJsxExpressionAttribute';

const spreadExpression = (attribute: MdxAttribute) =>
	(typeof attribute.value === 'string' ? attribute.value : '')
		.replace(/^\s*\.\.\./, '')
		.trim();

const jsxAttribute = (
	attribute: MdxAttribute,
	component: boolean,
	framework: MdxFramework
) => {
	const { value } = attribute;
	if (isSpread(attribute)) {
		const spread = spreadExpression(attribute);
		if (framework === 'svelte') return `{...${spread}}`;

		return `v-bind="${quoteExpression(spread)}"`;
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

const SELECTOR = /selector\s*:\s*['"`]([^'"`]+)['"`]/;
const SCRIPT_EXTENSIONS = ['', '.ts', '.js', '/index.ts', '/index.js'];
const escapeRegex = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* The element an Angular selector can be written as: a tag (`app-card`),
 * or a tag with an attribute (`button[mat-button]`). */
const usableSelector = (selector: string) =>
	selector
		.split(',')
		.map((part) => part.trim())
		.map((part) => {
			const plain: AngularSelector = { tag: part };
			if (/^[a-z][\w-]*$/.test(part)) return plain;
			const withAttribute = /^([a-z][\w-]*)\[([\w-]+)\]$/.exec(part);
			if (!withAttribute?.[1] || !withAttribute[2]) return undefined;
			const attributed: AngularSelector = {
				attribute: withAttribute[2],
				tag: withAttribute[1]
			};

			return attributed;
		})
		.find((found) => found !== undefined);

/* A component in a published library: its compiled declaration names its
 * selector (`ɵɵngDeclareComponent({ …, type: MatButton, …, selector: "…" })`,
 * or a fully compiled `ɵɵdefineComponent`). */
const packageSelector = (specifier: string, file: string, name: string) => {
	if (name === 'default' || name === '*') return undefined;
	let resolved: string;
	try {
		resolved = Bun.resolveSync(specifier, dirname(file));
	} catch {
		return undefined;
	}
	const code = readFileSync(resolved, 'utf-8');
	const declared = new RegExp(
		`type:\\s*${escapeRegex(name)}\\s*,[^{}]*?selector:\\s*["'\`]([^"'\`]+)["'\`]`
	).exec(code)?.[1];
	if (declared) return usableSelector(declared);
	const defined = new RegExp(
		`type:\\s*${escapeRegex(name)}\\s*,[^{}]*?selectors:\\s*\\[\\[\\s*"([a-z][\\w-]*)"`
	).exec(code)?.[1];

	return defined ? { tag: defined } : undefined;
};

/* The element an imported Angular component is written as: its own
 * `selector`, read from its source, or from a library's compiled code. */
const angularSelectorOf = (imported: ImportedName, file: string) => {
	const { from, imported: name } = imported;
	if (!from.startsWith('.') && !from.startsWith('/'))
		return packageSelector(from, file, name);
	const [path = ''] = from.split('?');
	const target = resolve(dirname(file), path);
	if (from.endsWith('.svg?component'))
		return { tag: angularSvgSelector(basename(target)) };
	if (/\.mdx?$/.test(path)) return { tag: mdxSelector(target) };
	const found = SCRIPT_EXTENSIONS.map(
		(extension) => `${target}${extension}`
	).find((candidate) => existsSync(candidate) && !candidate.endsWith(sep));
	if (!found) return undefined;
	const selector = SELECTOR.exec(readFileSync(found, 'utf-8'))?.[1];

	return selector ? usableSelector(selector) : undefined;
};

const openSelector = (selector: AngularSelector, attributes: string[]) =>
	[
		selector.tag,
		...(selector.attribute ? [selector.attribute] : []),
		...attributes
	].join(' ');

/* Rendering is recursive, so its types are written once here. */
type RenderNode = (node: MdxNode, context: TemplateContext) => string;
type RenderChildren = (
	nodes: MdxNode[] | undefined,
	context: TemplateContext
) => string;

const renderChildren: RenderChildren = (nodes, context) =>
	(nodes ?? []).map((node) => renderNode(node, context)).join('');

const sourceOf = (node: unknown, context: TemplateContext) => {
	const estree = toEstree(node);

	return estree
		? context.source.slice(estree.start ?? 0, estree.end ?? 0)
		: '';
};

const interpolation = (expression: string, framework: MdxFramework) =>
	framework === 'svelte' ? `{${expression}}` : `{{ ${expression} }}`;

/* ---- JSX inside an expression ---- */

/* JSX text as React reads it: each line trimmed where it meets another
 * line, blank lines dropped, the rest joined by one space. */
const jsxText = (raw: string) => {
	const lines = raw.split(/\r\n|\n|\r/);
	const last = lines.length - 1;

	return lines
		.map((line, index) => {
			const start = index === 0 ? line : line.replace(/^[ \t]+/, '');

			return index === last ? start : start.replace(/[ \t]+$/, '');
		})
		.filter((line, index) => line !== '' || (index === 0 && last === 0))
		.join(' ');
};

const jsxName = (node: unknown, context: TemplateContext) => {
	const estree = toEstree(node);
	if (!estree) return '';
	if (estree.type === 'JSXIdentifier') return nameOf(estree) ?? '';

	return sourceOf(estree, context);
};

/* An estree JSX node as the MDX nodes the templates are written from, so
 * JSX in an expression renders exactly as JSX in the markdown does. An
 * expression inside it stays estree (`estreeExpression`). */
type JsxToNodes = (node: EstreeNode, context: TemplateContext) => MdxNode[];

const namedAttribute = (name: string, value: MdxAttribute['value']) => {
	const attribute: MdxAttribute = { name, type: 'mdxJsxAttribute', value };

	return [attribute];
};

const jsxAttributes = (opening: EstreeNode, context: TemplateContext) =>
	estreeList(opening.attributes).flatMap((attribute) => {
		if (attribute.type === 'JSXSpreadAttribute') {
			const spread: MdxAttribute = {
				type: 'mdxJsxExpressionAttribute',
				value: `...${sourceOf(attribute.argument, context)}`
			};

			return [spread];
		}
		const name = jsxName(attribute.name, context);
		if (name === 'key') return NO_ATTRIBUTES;
		const value = toEstree(attribute.value);
		if (!value) return namedAttribute(name, null);
		if (value.type === 'Literal' && typeof value.value === 'string')
			return namedAttribute(name, value.value);
		const expression = toEstree(value.expression) ?? value;
		if (hasJsx(expression))
			throw new MdxError(
				context.file,
				`JSX in an attribute (${name}={…}) has no ${context.framework} template counterpart; pass a component.`
			);

		return namedAttribute(name, {
			type: 'mdxJsxAttributeValueExpression',
			value: sourceOf(expression, context)
		});
	});

const jsxChildren = (node: EstreeNode, context: TemplateContext) =>
	estreeList(node.children).flatMap((child) => {
		if (child.type === 'JSXText') {
			const text = jsxText(
				typeof child.value === 'string' ? child.value : ''
			);
			const textNode: MdxNode = { type: 'text', value: text };

			return text ? [textNode] : NO_NODES;
		}
		if (child.type === 'JSXExpressionContainer') {
			const expression = toEstree(child.expression);
			if (!expression || expression.type === 'JSXEmptyExpression')
				return NO_NODES;
			const expressionNode: MdxNode = {
				estree: expression,
				type: 'estreeExpression'
			};

			return [expressionNode];
		}

		return jsxToNodes(child, context);
	});

const jsxToNodes: JsxToNodes = (node, context) => {
	if (node.type === 'JSXFragment') return jsxChildren(node, context);
	const opening = toEstree(node.openingElement);
	if (!opening) return [];

	return [
		{
			attributes: jsxAttributes(opening, context),
			children: jsxChildren(node, context),
			name: jsxName(opening.name, context),
			type: 'mdxJsxTextElement'
		}
	];
};

/* The `key` a list item's JSX gives, to track it by. */
const jsxKey = (node: EstreeNode | undefined, context: TemplateContext) => {
	const opening = toEstree(node?.openingElement);
	const key = estreeList(opening?.attributes).find(
		(attribute) =>
			attribute.type === 'JSXAttribute' &&
			jsxName(attribute.name, context) === 'key'
	);
	const value = toEstree(key?.value);
	if (!value) return undefined;
	if (value.type === 'Literal') return JSON.stringify(value.value);

	return sourceOf(value.expression, context);
};

/* What a `.map()` callback returns: its expression body, or a block that
 * only returns. */
const mappedResult = (callback: EstreeNode) => {
	const body = toEstree(callback.body);
	if (!body) return undefined;
	if (body.type !== 'BlockStatement') return body;
	const [only, ...rest] = estreeList(body.body);
	if (rest.length > 0 || only?.type !== 'ReturnStatement') return undefined;

	return toEstree(only.argument);
};

type RenderEstree = (node: EstreeNode, context: TemplateContext) => string;

const renderIf = (
	test: string,
	then: string,
	otherwise: string | undefined,
	framework: MdxFramework
) => {
	if (framework === 'svelte')
		return otherwise === undefined
			? `{#if ${test}}${then}{/if}`
			: `{#if ${test}}${then}{:else}${otherwise}{/if}`;

	return otherwise === undefined
		? `@if (${test}) {${then}}`
		: `@if (${test}) {${then}} @else {${otherwise}}`;
};

const renderMap = (node: EstreeNode, context: TemplateContext) => {
	const callee = toEstree(node.callee);
	const [callback] = estreeList(node.arguments);
	if (
		callee?.type !== 'MemberExpression' ||
		nameOf(callee.property) !== 'map' ||
		!callback ||
		(callback.type !== 'ArrowFunctionExpression' &&
			callback.type !== 'FunctionExpression')
	)
		return undefined;
	const result = mappedResult(callback);
	if (!result || !hasJsx(result)) return undefined;
	const list = sourceOf(callee.object, context);
	const [item, index] = estreeList(callback.params);
	const itemText = item ? sourceOf(item, context) : '__mdxItem';
	const indexName = index ? nameOf(index) : undefined;
	const key = jsxKey(isJsx(result) ? result : undefined, context);
	const body = renderEstree(result, context);
	if (context.framework === 'svelte')
		return `{#each ${list} as ${itemText}${indexName ? `, ${indexName}` : ''}${key ? ` (${key})` : ''}}${body}{/each}`;
	if (item && item.type !== 'Identifier')
		throw new MdxError(
			context.file,
			`Angular's @for takes one name per item; destructuring (${itemText}) has no counterpart.`
		);

	return `@for (${itemText} of ${list}; track ${key ?? '$index'}${indexName ? `; let ${indexName} = $index` : ''}) {${body}}`;
};

/* An expression as template markup: JSX becomes markup, and the JSX
 * shapes MDX content uses become the template's control flow. */
const renderEstree: RenderEstree = (node, context) => {
	const { framework } = context;
	if (!hasJsx(node)) return interpolation(sourceOf(node, context), framework);
	if (isJsx(node)) return renderChildren(jsxToNodes(node, context), context);
	if (node.type === 'LogicalExpression' && node.operator === '&&') {
		const right = toEstree(node.right);
		if (right && !hasJsx(node.left))
			return renderIf(
				sourceOf(node.left, context),
				renderEstree(right, context),
				undefined,
				framework
			);
	}
	if (node.type === 'ConditionalExpression' && !hasJsx(node.test)) {
		const consequent = toEstree(node.consequent);
		const alternate = toEstree(node.alternate);
		if (consequent && alternate)
			return renderIf(
				sourceOf(node.test, context),
				renderEstree(consequent, context),
				renderEstree(alternate, context),
				framework
			);
	}
	const mapped =
		node.type === 'CallExpression' ? renderMap(node, context) : undefined;
	if (mapped !== undefined) return mapped;
	throw new MdxError(
		context.file,
		`JSX inside {${sourceOf(node, context)}} has no ${framework} template counterpart: write it as markup, or as \`cond && <X />\`, \`cond ? <A /> : <B />\` or \`list.map((item) => <X />)\`.`
	);
};

/* ---- JSX inside an expression, for Vue: render calls ---- */

type ToRender = (node: EstreeNode, context: TemplateContext) => string;

const renderProps = (opening: EstreeNode, context: TemplateContext) => {
	const entries = estreeList(opening.attributes).map((attribute) => {
		if (attribute.type === 'JSXSpreadAttribute')
			return `...(${renderCode(toEstree(attribute.argument), context)})`;
		const name = jsxName(attribute.name, context);
		const key = JSON.stringify(PROPERTY_ATTRIBUTES[name] ?? name);
		const value = toEstree(attribute.value);
		if (!value) return `${key}: true`;
		if (value.type === 'Literal')
			return `${key}: ${JSON.stringify(value.value)}`;
		const expression =
			value.type === 'JSXExpressionContainer'
				? toEstree(value.expression)
				: value;

		return `${key}: ${renderCode(expression, context)}`;
	});

	return `{ ${entries.join(', ')} }`;
};

const renderChildCodes = (node: EstreeNode, context: TemplateContext) =>
	estreeList(node.children).flatMap((child) => {
		if (child.type === 'JSXText') {
			const text = jsxText(
				typeof child.value === 'string' ? child.value : ''
			);

			return text ? [JSON.stringify(text)] : [];
		}
		if (child.type === 'JSXExpressionContainer') {
			const expression = toEstree(child.expression);
			if (!expression || expression.type === 'JSXEmptyExpression')
				return [];

			return [renderCode(expression, context)];
		}

		return [jsxToRender(child, context)];
	});

/* A JSX node as Vue's `h()` calls. */
const jsxToRender: ToRender = (node, context) => {
	const children = renderChildCodes(node, context);
	if (node.type === 'JSXFragment') return `[${children.join(', ')}]`;
	const opening = toEstree(node.openingElement);
	if (!opening) return 'null';
	const name = jsxName(opening.name, context);
	const component = COMPONENT_NAME.test(name);
	const props = renderProps(opening, context);
	const type = component ? name : JSON.stringify(name);
	if (children.length === 0) return `__mdxH(${type}, ${props})`;
	if (component)
		return `__mdxH(${type}, ${props}, { default: () => [${children.join(', ')}] })`;

	return `__mdxH(${type}, ${props}, [${children.join(', ')}])`;
};

/* An expression's code with each JSX node in it replaced by render
 * calls: the JavaScript around them stays as written. */
const renderCode = (node: EstreeNode | undefined, context: TemplateContext) => {
	if (!node) return 'undefined';
	if (isJsx(node)) return jsxToRender(node, context);
	const outermost: EstreeNode[] = [];
	const collect = (value: unknown) => {
		if (Array.isArray(value)) {
			value.forEach(collect);

			return;
		}
		const child = toEstree(value);
		if (!child) return;
		if (isJsx(child)) {
			outermost.push(child);

			return;
		}
		Object.entries(child).forEach(([key, nested]) => {
			if (key !== 'loc' && key !== 'range') collect(nested);
		});
	};
	collect(node);
	const base = node.start ?? 0;
	let code = sourceOf(node, context);
	[...outermost]
		.sort((left, right) => (right.start ?? 0) - (left.start ?? 0))
		.forEach((jsx) => {
			const start = (jsx.start ?? 0) - base;
			const end = (jsx.end ?? 0) - base;
			code = `${code.slice(0, start)}${jsxToRender(jsx, context)}${code.slice(end)}`;
		});

	return code;
};

const renderVueJsx = (node: EstreeNode, context: TemplateContext) => {
	const name = `__mdxRender${context.renders.length}`;
	context.renders.push(`const ${name} = () => ${renderCode(node, context)};`);

	return `<component :is="${name}" />`;
};

const renderExpression = (node: MdxNode, context: TemplateContext) => {
	const [statement] = estreeList(node.estree?.body);
	const expression = toEstree(statement?.expression);
	if (!expression) return '';
	if (!hasJsx(expression))
		return interpolation(sourceOf(expression, context), context.framework);
	if (context.framework === 'vue') return renderVueJsx(expression, context);

	return renderEstree(expression, context);
};

/* ---- Components ---- */

/* An input given through `ngComponentOutlet`, as an expression. */
const outletInput = (value: MdxAttribute['value']) => {
	if (value === null || value === undefined) return 'true';
	if (typeof value === 'string') return JSON.stringify(value);

	return value.value;
};

/* A component Angular cannot write as its selector (it has none that can
 * be read, or it is given a spread): rendered by `ngComponentOutlet`, its
 * inputs built by a class member when a spread is among them. */
const renderOutlet = (
	node: MdxNode,
	name: string,
	context: TemplateContext
) => {
	if (node.children?.length)
		throw new MdxError(
			context.file,
			`<${name}> has children, but Angular can only render it through ngComponentOutlet (no selector to read, or a spread), which takes none.`
		);
	context.usesOutlet = true;
	const attributes = node.attributes ?? [];
	const entries = attributes.map((attribute) =>
		isSpread(attribute)
			? `...(${spreadExpression(attribute)})`
			: `${JSON.stringify(attribute.name ?? '')}: ${outletInput(attribute.value)}`
	);
	if (!attributes.some(isSpread)) {
		const outlet = entries.length
			? `${name}; inputs: { ${entries.join(', ')} }`
			: name;

		return `<ng-container *ngComponentOutlet="${quoteExpression(outlet)}" />`;
	}
	const member = `__mdxInputs${context.members.length}`;
	context.members.push(
		`\tprotected ${member}(): Record<string, unknown> {\n\t\tconst props = this.props;\n\t\treturn { ${entries.join(', ')} };\n\t}`
	);

	return `<ng-container *ngComponentOutlet="${quoteExpression(`${name}; inputs: ${member}()`)}" />`;
};

const renderComponent = (
	node: MdxNode,
	name: string,
	context: TemplateContext
) => {
	const { framework } = context;
	const [root = name] = name.split('.');
	context.components.add(root);
	if (framework !== 'angular') {
		const children = renderChildren(node.children, context);
		const attributes = (node.attributes ?? []).map((attribute) =>
			jsxAttribute(attribute, true, framework)
		);
		const open = [name, ...attributes].join(' ');

		return children ? `<${open}>${children}</${name}>` : `<${open} />`;
	}
	const imported = context.imports.get(root);
	const selector =
		name === root && imported
			? angularSelectorOf(imported, context.file)
			: undefined;
	const attributes = node.attributes ?? [];
	if (!selector || attributes.some(isSpread))
		return renderOutlet(node, name, context);
	const children = renderChildren(node.children, context);
	const written = attributes.map((attribute) =>
		jsxAttribute(attribute, true, framework)
	);

	return `<${openSelector(selector, written)}>${children}</${selector.tag}>`;
};

const renderJsxElement = (node: MdxNode, context: TemplateContext) => {
	const name = node.name ?? '';
	if (!name) return renderChildren(node.children, context);
	if (COMPONENT_NAME.test(name)) {
		const supplied = context.mapping.get(name);

		return renderComponent(node, supplied ?? name, context);
	}
	const all = node.attributes ?? [];
	const spreads = all.filter(isSpread);
	const attributes = (
		context.framework === 'angular' ? all.filter((a) => !isSpread(a)) : all
	).map((attribute) => jsxAttribute(attribute, false, context.framework));
	if (context.framework === 'angular' && spreads.length > 0) {
		context.usesAttrs = true;
		attributes.push(
			`[mdxAttrs]="${quoteExpression(`[${spreads.map(spreadExpression).join(', ')}]`)}"`
		);
	}
	const open = [name, ...attributes].join(' ');
	if (VOID_ELEMENTS.has(name)) return `<${open} />`;

	return `<${open}>${renderChildren(node.children, context)}</${name}>`;
};

const renderElement = (node: MdxNode, context: TemplateContext) => {
	const tag = node.tagName ?? 'div';
	const supplied = context.mapping.get(tag);
	if (supplied)
		return renderComponent(
			{
				attributes: propertiesAsAttributes(node.properties),
				children: node.children,
				name: supplied,
				type: 'mdxJsxFlowElement'
			},
			supplied,
			context
		);
	const open = [
		tag,
		...elementAttributes(node.properties, context.framework)
	].join(' ');
	if (VOID_ELEMENTS.has(tag)) return `<${open} />`;

	return `<${open}>${renderChildren(node.children, context)}</${tag}>`;
};

const renderNode: RenderNode = (node, context) => {
	switch (node.type) {
		case 'text':
			return escapeText(node.value ?? '', context.framework);
		case 'element':
			return renderElement(node, context);
		case 'mdxFlowExpression':
		case 'mdxTextExpression':
			return renderExpression(node, context);
		case 'estreeExpression':
			if (!node.estree) return '';
			if (context.framework === 'vue')
				return renderVueJsx(node.estree, context);

			return renderEstree(node.estree, context);
		case 'mdxJsxFlowElement':
		case 'mdxJsxTextElement':
			return renderJsxElement(node, context);
		default:
			return '';
	}
};

/* ---- mdx-components.ts ---- */

type ComponentMapping = {
	/* Element or component name → the name it is imported as. */
	byName: Map<string, string>;
	/* The import statements that bring them in. */
	imports: Map<string, ImportedName>;
	wrapper?: string;
};

const MAPPING_FILES = ['mdx-components.ts', 'mdx-components.js'];

/* The nearest `mdx-components.ts` above the MDX file, short of the
 * project root and `src/`: theirs are React's (Next's convention, read by
 * @mdx-js/mdx itself), so Svelte, Vue and Angular keep theirs in their own
 * directory. */
const mappingFileFor = (file: string) => {
	const root = process.cwd();
	const stops = new Set([root, resolve(root, 'src')]);
	const directories: string[] = [];
	for (
		let directory = dirname(file);
		directory !== dirname(directory) && !stops.has(directory);
		directory = dirname(directory)
	)
		directories.push(directory);

	return directories
		.flatMap((directory) =>
			MAPPING_FILES.map((name) => resolve(directory, name))
		)
		.find((path) => existsSync(path));
};

/* A specifier, as written in the mapping file, as the MDX file imports
 * it. */
const rebaseSpecifier = (
	specifier: string,
	fromFile: string,
	toFile: string
) => {
	if (!specifier.startsWith('.')) return specifier;
	const target = resolve(dirname(fromFile), specifier);
	const rebased = relative(dirname(toFile), target).split(sep).join('/');

	return rebased.startsWith('.') ? rebased : `./${rebased}`;
};

const mappedValue = (property: TS.ObjectLiteralElementLike) => {
	if (ts.isShorthandPropertyAssignment(property)) return property.name.text;
	if (
		ts.isPropertyAssignment(property) &&
		ts.isIdentifier(property.initializer)
	)
		return property.initializer.text;

	return undefined;
};

const readMapping = (file: string) => {
	const mappingFile = mappingFileFor(file);
	if (!mappingFile) return undefined;
	const source = ts.createSourceFile(
		mappingFile,
		readFileSync(mappingFile, 'utf-8'),
		ts.ScriptTarget.Latest,
		true
	);
	const imported = new Map<string, ImportedName>();
	let mapped: TS.ObjectLiteralExpression | undefined;
	const visit = (node: TS.Node) => {
		if (
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const from = node.moduleSpecifier.text;
			const clause = node.importClause;
			if (clause?.name)
				imported.set(clause.name.text, { from, imported: 'default' });
			const bindings = clause?.namedBindings;
			if (bindings && ts.isNamedImports(bindings))
				bindings.elements.forEach((element) =>
					imported.set(element.name.text, {
						from,
						imported: (element.propertyName ?? element.name).text
					})
				);
		}
		if (ts.isObjectLiteralExpression(node) && mapped === undefined) {
			const { parent } = node;
			const exported =
				(ts.isVariableDeclaration(parent) &&
					ts.isIdentifier(parent.name) &&
					parent.name.text === 'components') ||
				ts.isReturnStatement(parent) ||
				ts.isExportAssignment(parent);
			if (exported) mapped = node;
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	const mapping: ComponentMapping = { byName: new Map(), imports: new Map() };
	mapped?.properties.forEach((property) => {
		const key =
			property.name &&
			(ts.isIdentifier(property.name) ||
				ts.isStringLiteral(property.name))
				? property.name.text
				: undefined;
		const value = mappedValue(property);
		const from = value ? imported.get(value) : undefined;
		if (!key || !value || !from) return;
		const local = `MDX_${key.replace(/\W/g, '_')}`;
		mapping.imports.set(local, {
			from: rebaseSpecifier(from.from, mappingFile, file),
			imported: from.imported
		});
		if (key === 'wrapper') mapping.wrapper = local;
		else mapping.byName.set(key, local);
	});

	return mapping;
};

const importStatement = (local: string, { from, imported }: ImportedName) =>
	imported === 'default'
		? `import ${local} from ${JSON.stringify(from)};`
		: `import { ${imported} as ${local} } from ${JSON.stringify(from)};`;

/* ---- Layouts ---- */

/* `export default Layout` (or `export { default } from './Layout'`): the
 * layout wraps the content. The statement leaves the script, and the
 * layout is imported under one name. */
const layoutOf = (parsed: Parsed, file: string) => {
	const esm: Parsed['esm'] = [];
	let layout: string | undefined;
	const extra: string[] = [];
	parsed.esm.forEach((entry) => {
		const { node } = entry;
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = toEstree(node.declaration);
			if (declaration?.type !== 'Identifier')
				throw new MdxError(
					file,
					'a layout written inside the MDX (`export default function …`) is React-only; import the layout from its own file and `export default` it.'
				);
			layout = nameOf(declaration);

			return;
		}
		const defaultSpecifier =
			node.type === 'ExportNamedDeclaration'
				? estreeList(node.specifiers).find(
						(specifier) => nameOf(specifier.exported) === 'default'
					)
				: undefined;
		if (!defaultSpecifier) {
			esm.push(entry);

			return;
		}
		const from = isRecord(node.source) ? node.source.value : undefined;
		const local = nameOf(defaultSpecifier.local) ?? 'default';
		if (typeof from === 'string') {
			extra.push(importStatement(LAYOUT, { from, imported: local }));
			layout = LAYOUT;
		} else layout = local;
		const others = estreeList(node.specifiers).filter(
			(specifier) => specifier !== defaultSpecifier
		);
		if (others.length > 0)
			throw new MdxError(
				file,
				'export the layout on its own line (`export { default } from …`).'
			);
	});

	return { esm, extra, layout };
};

/* ---- Templates ---- */

const prepare = (parsed: Parsed, framework: MdxFramework, file: string) => {
	const { esm, extra, layout } = layoutOf(parsed, file);
	const mapping = readMapping(file);
	const imports = importSources(parsed);
	const extraStatements = [...extra];
	if (extra.length > 0) {
		const [statement = ''] = extra;
		const from = /from ("[^"]+")/.exec(statement)?.[1];
		const named = /\{ (\w+) as/.exec(statement)?.[1];
		if (from)
			imports.set(LAYOUT, {
				from: JSON.parse(from),
				imported: named ?? 'default'
			});
	}
	const byName = new Map<string, string>();
	mapping?.byName.forEach((local, key) => {
		// A name the MDX imports itself is its own, not the mapping's.
		if (imports.has(key)) return;
		byName.set(key, local);
	});
	const used = new Set<string>();
	const context: TemplateContext = {
		components: new Set(),
		file,
		framework,
		imports,
		mapping: byName,
		members: [],
		renders: [],
		source: parsed.source,
		usesAttrs: false,
		usesOutlet: false
	};
	mapping?.imports.forEach((imported, local) => imports.set(local, imported));
	const content = renderChildren(parsed.nodes, context).trim();
	const wrapper = layout ?? mapping?.wrapper;
	const markup = wrapper ? wrapLayout(wrapper, content, context) : content;
	context.components.forEach((name) => used.add(name));
	if (mapping?.wrapper && !layout) used.add(mapping.wrapper);
	mapping?.imports.forEach((imported, local) => {
		if (used.has(local))
			extraStatements.push(importStatement(local, imported));
	});

	return {
		context,
		esm: [...esm.map(({ text }) => text), ...extraStatements],
		esmNodes: esm.map(({ node }) => node),
		markup
	};
};

const wrapLayout = (
	name: string,
	content: string,
	context: TemplateContext
) => {
	context.components.add(name);
	if (context.framework === 'svelte')
		return `<${name} {...props}>${content}</${name}>`;
	if (context.framework === 'vue')
		return `<${name} v-bind="props">${content}</${name}>`;
	const imported = context.imports.get(name);
	const selector = imported
		? angularSelectorOf(imported, context.file)
		: undefined;
	if (!selector)
		throw new MdxError(
			context.file,
			'the layout has no Angular selector to read; import it from its own file.'
		);

	return `<${openSelector(selector, [])}>${content}</${selector.tag}>`;
};

const svelteSource = (parsed: Parsed, file: string) => {
	const { esm, markup } = prepare(parsed, 'svelte', file);

	return [
		...(esm.length > 0
			? [`<script module>\n${esm.join('\n')}\n</script>`]
			: []),
		'<script>\n\tlet props = $props();\n</script>',
		markup,
		''
	].join('\n');
};

const vueSource = (parsed: Parsed, file: string) => {
	const { context, esm, markup } = prepare(parsed, 'vue', file);

	return [
		...(esm.length > 0 ? [`<script>\n${esm.join('\n')}\n</script>`] : []),
		[
			'<script setup>',
			"import { h as __mdxH, useAttrs } from 'vue';",
			'defineOptions({ inheritAttrs: false });',
			'const props = useAttrs();',
			...context.renders,
			'</script>'
		].join('\n'),
		`<template>${markup}</template>`,
		''
	].join('\n');
};

/* Sets an element's attributes from objects, for a spread on an element
 * (`<div {...attrs}>`): Angular templates have no spread. */
const ATTRS_DIRECTIVE = [
	"@__MdxDirective({ selector: '[mdxAttrs]', standalone: true })",
	'export class MdxAttrs implements __MdxOnChanges {',
	'\t@__MdxInput() mdxAttrs: unknown[] = [];',
	'\tprivate readonly element = __mdxInject(__MdxElementRef);',
	'\tprivate readonly renderer = __mdxInject(__MdxRenderer2);',
	'\tprivate applied: string[] = [];',
	'\tngOnChanges() {',
	'\t\tconst names: Record<string, string> = { className: "class", htmlFor: "for" };',
	'\t\tconst next: Record<string, unknown> = {};',
	'\t\tfor (const entry of this.mdxAttrs)',
	"\t\t\tif (entry && typeof entry === 'object') Object.assign(next, entry);",
	'\t\tconst host = this.element.nativeElement;',
	'\t\tfor (const name of this.applied) if (!(name in next)) this.renderer.removeAttribute(host, names[name] ?? name);',
	'\t\tthis.applied = [];',
	'\t\tfor (const [name, value] of Object.entries(next)) {',
	'\t\t\tconst attribute = names[name] ?? name;',
	'\t\t\tif (value === false || value === null || value === undefined) { this.renderer.removeAttribute(host, attribute); continue; }',
	"\t\t\tthis.renderer.setAttribute(host, attribute, value === true ? '' : String(value));",
	'\t\t\tthis.applied.push(name);',
	'\t\t}',
	'\t}',
	'}'
];

const angularSource = (parsed: Parsed, file: string) => {
	const { context, esm, esmNodes, markup } = prepare(parsed, 'angular', file);
	const declared = esmNodes.flatMap((node) => declaredNames(node));
	const fields = [...new Set(declared)]
		.filter((name) => name !== 'props')
		.map((name) => `\tprotected readonly ${name} = ${name};`);
	const imports = [...context.components].filter((name) => {
		const imported = context.imports.get(name);

		return imported && angularSelectorOf(imported, file) !== undefined;
	});
	const decoratorImports = [
		...imports,
		...(context.usesOutlet ? ['NgComponentOutlet'] : []),
		...(context.usesAttrs ? ['MdxAttrs'] : [])
	];

	return [
		"import { Component, inject as __mdxInject, REQUEST_CONTEXT as __MDX_REQUEST_CONTEXT } from '@angular/core';",
		...(context.usesAttrs
			? [
					"import { Directive as __MdxDirective, ElementRef as __MdxElementRef, Input as __MdxInput, Renderer2 as __MdxRenderer2, type OnChanges as __MdxOnChanges } from '@angular/core';"
				]
			: []),
		...(context.usesOutlet
			? ["import { NgComponentOutlet } from '@angular/common';"]
			: []),
		...esm,
		'',
		...(context.usesAttrs ? [...ATTRS_DIRECTIVE, ''] : []),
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
		...context.members,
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
