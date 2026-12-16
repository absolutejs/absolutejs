/* The per-file part of a Next.js conversion: `next/*` imports move to the
 * framework, and the JSX that Next shaped differently changes with them.
 *
 * - `next/link`: the framework `Link`. An `<a>` child's attributes move onto
 *   `Link` (Next before 13 wanted the `<a>`; this `Link` renders its own),
 *   `passHref`, `legacyBehavior`, `shallow`, `scroll` and `locale` go,
 *   `prefetch` becomes a mode, `as` becomes the `href`, and an object `href`
 *   is formatted with `formatNextUrl`.
 * - `next/head`: `<Head>…</Head>` becomes a fragment. React 19 hoists
 *   `<title>`, `<meta>` and `<link>` into the document head wherever they
 *   render, which is what `next/head` did.
 * - `next/image`, `next/script`: the framework components, same props.
 * - `next/router`, `next/navigation`, `next/dynamic`, `next/error`,
 *   `next/app`, `next/document` and `next` (the types): the same exports
 *   from `@absolutejs/absolute/next/*`.
 * - Anything else from `next` is reported and left alone. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import {
	applyEdits,
	type NextFinding,
	parseSource,
	type TextEdit,
	visit
} from './source';

const COMPONENTS = '@absolutejs/absolute/react/components';
const NEXT = '@absolutejs/absolute/next';

/* Imports that keep their names and change module. */
const RENAMED: Record<string, string> = {
	'@next/env': `${NEXT}/env`,
	'@next/third-parties/google': `${NEXT}/third-parties/google`,
	next: NEXT,
	'next/app': `${NEXT}/app`,
	'next/cache': `${NEXT}/cache`,
	'next/document': `${NEXT}/document`,
	'next/dynamic': `${NEXT}/dynamic`,
	'next/error': `${NEXT}/error`,
	'next/headers': `${NEXT}/headers`,
	'next/navigation': `${NEXT}/navigation`,
	'next/router': `${NEXT}/router`,
	'next/server': `${NEXT}/server`,
	// Next ships styled-jsx; its `css` tag needs Next's Babel plugin.
	'styled-jsx': `${NEXT}/styled-jsx`,
	'styled-jsx/css': `${NEXT}/styled-jsx-css`
};

/* Default imports that become a named framework component. */
const COMPONENT_DEFAULTS: Record<string, string> = {
	'next/image': 'Image',
	'next/link': 'Link',
	'next/script': 'Script'
};

const UNSUPPORTED: Record<string, string> = {
	'next/amp': 'AMP has no counterpart; remove the AMP variant.',
	'next/config':
		'`getConfig()` (publicRuntimeConfig) has no counterpart; read `process.env` instead.'
};

const LINK_DROPPED = new Set([
	'legacyBehavior',
	'locale',
	'passHref',
	'scroll',
	'shallow'
]);

const moduleOf = (declaration: TypeScript.ImportDeclaration) =>
	ts.isStringLiteral(declaration.moduleSpecifier)
		? declaration.moduleSpecifier.text
		: '';

type JsxTarget = TypeScript.JsxElement | TypeScript.JsxSelfClosingElement;

const tagName = (element: JsxTarget) =>
	(ts.isJsxElement(element)
		? element.openingElement.tagName
		: element.tagName
	).getText();

const attributesOf = (element: JsxTarget) =>
	(ts.isJsxElement(element) ? element.openingElement : element).attributes
		.properties;

const attributeName = (attribute: TypeScript.JsxAttributeLike) =>
	ts.isJsxAttribute(attribute) ? attribute.name.getText() : undefined;

/* The meaningful children: whitespace-only text dropped. */
const meaningfulChildren = (element: TypeScript.JsxElement) =>
	element.children.filter(
		(child) => !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces)
	);

export type RewriteResult = {
	changed: boolean;
	/** `localFont` files to copy into the public directory: repo path → public path. */
	fontFiles: Record<string, string>;
	findings: NextFinding[];
	text: string;
	/** `next/head` was used and is gone. */
	usedHead: boolean;
};

/* What one file's rewrite collects as it walks the file. */
type RewriteState = {
	edits: TextEdit[];
	findings: NextFinding[];
	fontFiles: Record<string, string>;
	headNames: Set<string>;
	linkNames: Set<string>;
	localFontNames: Set<string>;
	path: string;
	source: TypeScript.SourceFile;
};

const replaceStatement = (
	statement: TypeScript.Statement,
	text: string,
	state: RewriteState
) =>
	state.edits.push({
		end: statement.getEnd(),
		start: statement.getStart(state.source),
		text
	});

/* `import Link from 'next/link'` → `import { Link } from '…/components'`. */
const rewriteComponentImport = (
	statement: TypeScript.ImportDeclaration,
	clause: TypeScript.ImportClause,
	from: string,
	component: string,
	state: RewriteState
) => {
	const local = clause.name?.text;
	if (from === 'next/link' && local) state.linkNames.add(local);
	const named: string[] = [];
	if (local)
		named.push(
			local === component ? component : `${component} as ${local}`
		);
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamedImports(bindings))
		named.push(
			...bindings.elements.map((element) => element.getText(state.source))
		);
	const typeOnly = clause.isTypeOnly ? 'type ' : '';
	replaceStatement(
		statement,
		`import ${typeOnly}{ ${named.join(', ')} } from '${COMPONENTS}';`,
		state
	);
};

/* `Inter` → `const Inter = googleFontFamily('Inter')`. */
const rewriteGoogleFontImport = (
	statement: TypeScript.ImportDeclaration,
	clause: TypeScript.ImportClause,
	state: RewriteState
) => {
	const bindings = clause.namedBindings;
	const fonts =
		bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
	const lines = [
		`import { googleFontFamily } from '${NEXT}/font';`,
		...fonts.map((element) => {
			const family = (element.propertyName ?? element.name).text.replace(
				/_/g,
				' '
			);

			return `const ${element.name.text} = googleFontFamily(${JSON.stringify(family)});`;
		})
	];
	replaceStatement(statement, lines.join('\n'), state);
};

const rewriteImport = (
	statement: TypeScript.ImportDeclaration,
	state: RewriteState
) => {
	const { path, source } = state;
	const from = moduleOf(statement);
	const clause = statement.importClause;
	const specifier = statement.moduleSpecifier;
	const renamed = RENAMED[from];
	if (renamed) {
		state.edits.push({
			end: specifier.getEnd(),
			start: specifier.getStart(source),
			text: `'${renamed}'`
		});
		if (from === 'next/cache')
			state.findings.push({
				file: path,
				message:
					'`next/cache`: pages render on each request, so revalidate calls do nothing and `unstable_cache` runs its function.',
				severity: 'converted'
			});

		return;
	}
	const component = COMPONENT_DEFAULTS[from];
	if (component && clause) {
		rewriteComponentImport(statement, clause, from, component, state);

		return;
	}
	if (from === 'next/font/google' && clause) {
		rewriteGoogleFontImport(statement, clause, state);

		return;
	}
	if (from === 'next/font/local' && clause?.name) {
		state.localFontNames.add(clause.name.text);
		const local = clause.name.text;
		replaceStatement(
			statement,
			`import { ${local === 'localFont' ? 'localFont' : `localFont as ${local}`} } from '${NEXT}/font';`,
			state
		);

		return;
	}
	if (from === 'next/head' && clause?.name) {
		state.headNames.add(clause.name.text);
		replaceStatement(statement, '', state);

		return;
	}
	const unsupported = Object.entries(UNSUPPORTED).find(
		([prefix]) => from === prefix || from.startsWith(`${prefix}/`)
	);
	if (unsupported)
		state.findings.push({
			file: path,
			message: `\`${from}\`: ${unsupported[1]}`,
			severity: 'manual'
		});
};

/* localFont({ src: './fonts/Geist.woff2' }): the files move to public/. */
const rewriteLocalFontSources = (
	node: TypeScript.CallExpression,
	state: RewriteState
) => {
	const { path, source } = state;
	visit(node, (child) => {
		if (!ts.isStringLiteral(child) || !child.text.startsWith('.')) return;
		const property = child.parent;
		const isSource = ts.isPropertyAssignment(property)
			? ['src', 'path'].includes(property.name.getText(source))
			: ts.isArrayLiteralExpression(property);
		if (!isSource) return;
		const repoPath = joinRelative(path, child.text);
		const publicPath = `/next-fonts/${repoPath.replace(/^.*\//, '')}`;
		state.fontFiles[repoPath] = publicPath;
		state.edits.push({
			end: child.getEnd(),
			start: child.getStart(source),
			text: JSON.stringify(publicPath)
		});
	});
};

/* styled-jsx: `<style jsx>` is a plain `<style>` here (scoping is lost). */
const rewriteStyledJsx = (
	node: TypeScript.JsxOpeningElement,
	state: RewriteState
) => {
	const styledJsx = node.attributes.properties.filter((attribute) =>
		['global', 'jsx'].includes(attributeName(attribute) ?? '')
	);
	if (!styledJsx.some((attribute) => attributeName(attribute) === 'jsx'))
		return;
	for (const attribute of styledJsx)
		state.edits.push({
			end: attribute.getEnd(),
			start: attribute.getFullStart(),
			text: ''
		});
	if (!styledJsx.some((attribute) => attributeName(attribute) === 'global'))
		state.findings.push({
			file: state.path,
			message:
				'`<style jsx>` became a plain `<style>`: its rules now apply to the whole page, not only this component.',
			severity: 'converted'
		});
};

const checkHeadReference = (
	node: TypeScript.Identifier,
	state: RewriteState
) => {
	const { parent } = node;
	const inTag =
		(ts.isJsxOpeningElement(parent) ||
			ts.isJsxClosingElement(parent) ||
			ts.isJsxSelfClosingElement(parent)) &&
		parent.tagName === node;
	if (!inTag && !ts.isImportClause(parent))
		state.findings.push({
			file: state.path,
			message:
				"`next/head`'s `Head` is used outside JSX; it no longer exists.",
			severity: 'manual'
		});
};

/* `<Head>…</Head>` → `<>…</>`. */
const unwrapHead = (node: JsxTarget, state: RewriteState) => {
	const { edits, source } = state;
	if (ts.isJsxSelfClosingElement(node)) {
		edits.push({
			end: node.getEnd(),
			start: node.getStart(source),
			text: '<></>'
		});

		return;
	}
	const opening = node.openingElement;
	const closing = node.closingElement;
	edits.push({
		end: opening.getEnd(),
		start: opening.getStart(source),
		text: '<>'
	});
	edits.push({
		end: closing.getEnd(),
		start: closing.getStart(source),
		text: '</>'
	});
};

/* A source file `rewriteNextSource` has imports to rewrite in: `next`,
 * `next/*`, `@next/*`, `styled-jsx` or `styled-jsx/css` (every key of RENAMED and the
 * component modules). A shared helper module (`styles/global.js`) needs it
 * as much as a page does. */
export const importsNextModule = (text: string) =>
	/from\s+['"](?:next(?:\/|['"])|@next\/|styled-jsx(?:\/css)?['"])/.test(
		text
	);

export const rewriteNextSource = (
	path: string,
	text: string
): RewriteResult => {
	const source = parseSource(path, text);
	const state: RewriteState = {
		edits: [],
		findings: [],
		fontFiles: {},
		headNames: new Set<string>(),
		linkNames: new Set<string>(),
		localFontNames: new Set<string>(),
		path,
		source
	};
	const { edits, findings, fontFiles, headNames, linkNames, localFontNames } =
		state;
	let needsFormatUrl = false;

	for (const statement of source.statements)
		if (ts.isImportDeclaration(statement)) rewriteImport(statement, state);

	visit(source, (node) => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			localFontNames.has(node.expression.text)
		)
			rewriteLocalFontSources(node, state);
		if (
			ts.isJsxOpeningElement(node) &&
			node.tagName.getText(source) === 'style'
		)
			rewriteStyledJsx(node, state);
		if (ts.isIdentifier(node) && headNames.has(node.text))
			checkHeadReference(node, state);
		if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return;
		const name = tagName(node);
		if (headNames.has(name)) {
			unwrapHead(node, state);

			return;
		}
		if (!linkNames.has(name)) return;
		const result = rewriteLink(node, source, path);
		edits.push(...result.edits);
		findings.push(...result.findings);
		if (result.formatsUrl) needsFormatUrl = true;
	});

	if (needsFormatUrl) {
		edits.push({
			end: 0,
			start: 0,
			text: `import { formatNextUrl } from '${NEXT}/router';\n`
		});
	}
	const rewritten = applyEdits(text, edits);

	return {
		changed: rewritten !== text,
		findings,
		fontFiles,
		text: rewritten,
		usedHead: headNames.size > 0
	};
};

/* `pages/_app.tsx` + `../fonts/a.woff2` → `fonts/a.woff2`. */
const joinRelative = (fromFile: string, specifier: string) => {
	const parts = fromFile.split('/').slice(0, -1);
	for (const part of specifier.split('/')) {
		if (part === '..') parts.pop();
		else if (part !== '.' && part !== '') parts.push(part);
	}

	return parts.join('/');
};

/* `href`, or `as` when Link had one: an object is formatted at run time. */
const linkHref = (
	attribute: TypeScript.JsxAttribute,
	asAttribute: TypeScript.JsxAttributeLike | undefined,
	source: TypeScript.SourceFile
) => {
	const value =
		(asAttribute && ts.isJsxAttribute(asAttribute)
			? asAttribute.initializer
			: undefined) ?? attribute.initializer;
	const expression =
		value && ts.isJsxExpression(value) ? value.expression : undefined;
	if (expression && ts.isObjectLiteralExpression(expression))
		return {
			formatsUrl: true,
			text: `href={formatNextUrl(${expression.getText(source)})}`
		};

	return {
		formatsUrl: false,
		text: `href=${value?.getText(source) ?? '""'}`
	};
};

/* One of Link's attributes as the framework Link takes it, or undefined when it goes. */
const linkAttribute = (
	attribute: TypeScript.JsxAttributeLike,
	asAttribute: TypeScript.JsxAttributeLike | undefined,
	source: TypeScript.SourceFile
) => {
	const name = attributeName(attribute);
	if (name && LINK_DROPPED.has(name)) return undefined;
	if (name === 'as') return undefined;
	if (name === 'href' && ts.isJsxAttribute(attribute))
		return linkHref(attribute, asAttribute, source);
	if (name === 'prefetch' && ts.isJsxAttribute(attribute)) {
		const value = attribute.initializer;
		const off =
			value &&
			ts.isJsxExpression(value) &&
			value.expression?.kind === ts.SyntaxKind.FalseKeyword;

		return {
			formatsUrl: false,
			text: off ? 'prefetch="none"' : 'prefetch="viewport"'
		};
	}

	return { formatsUrl: false, text: attribute.getText(source) };
};

/* The `<a>` child's attributes join Link's (Link's own win) and its tags
 * go; what was inside it stays, edits and all. */
const absorbAnchor = (
	anchor: JsxTarget,
	named: ReadonlyMap<string, TypeScript.JsxAttributeLike>,
	source: TypeScript.SourceFile,
	kept: string[],
	edits: TextEdit[]
) => {
	for (const attribute of attributesOf(anchor)) {
		const name = attributeName(attribute);
		if (name && (named.has(name) || name === 'href')) continue;
		kept.push(attribute.getText(source));
	}
	if (!ts.isJsxElement(anchor)) {
		edits.push({
			end: anchor.getEnd(),
			start: anchor.getStart(source),
			text: ''
		});

		return;
	}
	const { closingElement, openingElement } = anchor;
	edits.push({
		end: openingElement.getEnd(),
		start: openingElement.getStart(source),
		text: ''
	});
	edits.push({
		end: closingElement.getEnd(),
		start: closingElement.getStart(source),
		text: ''
	});
};

const rewriteLink = (
	element: JsxTarget,
	source: TypeScript.SourceFile,
	path: string
) => {
	const edits: TextEdit[] = [];
	const findings: NextFinding[] = [];
	let formatsUrl = false;
	const attributes = attributesOf(element);
	const named = new Map(
		attributes.flatMap((attribute) => {
			const name = attributeName(attribute);

			return name ? [[name, attribute] as const] : [];
		})
	);
	const asAttribute = named.get('as');
	const kept: string[] = [];
	for (const attribute of attributes) {
		const converted = linkAttribute(attribute, asAttribute, source);
		if (!converted) continue;
		kept.push(converted.text);
		if (converted.formatsUrl) formatsUrl = true;
	}

	const inner = ts.isJsxElement(element) ? meaningfulChildren(element) : [];
	const only = inner.length === 1 ? inner[0] : undefined;
	const onlyElement =
		only && (ts.isJsxElement(only) || ts.isJsxSelfClosingElement(only))
			? only
			: undefined;
	if (onlyElement && tagName(onlyElement) === 'a')
		absorbAnchor(onlyElement, named, source, kept, edits);
	else if (
		onlyElement &&
		/^[A-Z]/.test(tagName(onlyElement)) &&
		named.has('passHref')
	) {
		findings.push({
			file: path,
			message: `\`<Link passHref>\` around \`<${tagName(onlyElement)}>\`: Link now renders its own \`<a>\`; if \`${tagName(onlyElement)}\` renders one too, render its content instead.`,
			severity: 'manual'
		});
	}

	const opening = ts.isJsxElement(element) ? element.openingElement : element;
	const tag = opening.tagName.getText(source);
	const attributeText = kept.length > 0 ? ` ${kept.join(' ')}` : '';
	edits.push({
		end: opening.getEnd(),
		start: opening.getStart(source),
		text: ts.isJsxSelfClosingElement(element)
			? `<${tag}${attributeText} />`
			: `<${tag}${attributeText}>`
	});

	return { edits, findings, formatsUrl };
};
