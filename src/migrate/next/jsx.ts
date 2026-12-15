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
import { applyEdits, type NextFinding, parseSource, type TextEdit, visit } from './source';

const COMPONENTS = '@absolutejs/absolute/react/components';
const NEXT = '@absolutejs/absolute/next';

/* Imports that keep their names and change module. */
const RENAMED: Record<string, string> = {
	next: NEXT,
	'next/app': `${NEXT}/app`,
	'next/document': `${NEXT}/document`,
	'next/dynamic': `${NEXT}/dynamic`,
	'next/error': `${NEXT}/error`,
	'@next/env': `${NEXT}/env`,
	'@next/third-parties/google': `${NEXT}/third-parties/google`,
	'next/cache': `${NEXT}/cache`,
	'next/headers': `${NEXT}/headers`,
	'next/server': `${NEXT}/server`,
	'next/navigation': `${NEXT}/navigation`,
	'next/router': `${NEXT}/router`
};

/* Default imports that become a named framework component. */
const COMPONENT_DEFAULTS: Record<string, string> = {
	'next/image': 'Image',
	'next/link': 'Link',
	'next/script': 'Script'
};

const UNSUPPORTED: Record<string, string> = {
	'next/amp': 'AMP has no counterpart; remove the AMP variant.',
	'next/config': '`getConfig()` (publicRuntimeConfig) has no counterpart; read `process.env` instead.',
};

const LINK_DROPPED = new Set(['legacyBehavior', 'locale', 'passHref', 'scroll', 'shallow']);

const moduleOf = (declaration: TypeScript.ImportDeclaration) =>
	ts.isStringLiteral(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : '';

type JsxTarget = TypeScript.JsxElement | TypeScript.JsxSelfClosingElement;

const tagName = (element: JsxTarget) =>
	(ts.isJsxElement(element) ? element.openingElement.tagName : element.tagName).getText();

const attributesOf = (element: JsxTarget) =>
	(ts.isJsxElement(element) ? element.openingElement : element).attributes.properties;

const attributeName = (attribute: TypeScript.JsxAttributeLike) =>
	ts.isJsxAttribute(attribute) ? attribute.name.getText() : undefined;

/* The meaningful children: whitespace-only text dropped. */
const meaningfulChildren = (element: TypeScript.JsxElement) =>
	element.children.filter((child) => !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces));

export type RewriteResult = {
	changed: boolean;
	/** `localFont` files to copy into the public directory: repo path → public path. */
	fontFiles: Record<string, string>;
	findings: NextFinding[];
	text: string;
	/** `next/head` was used and is gone. */
	usedHead: boolean;
};

export const rewriteNextSource = (path: string, text: string): RewriteResult => {
	const source = parseSource(path, text);
	const edits: TextEdit[] = [];
	const findings: NextFinding[] = [];
	const linkNames = new Set<string>();
	const headNames = new Set<string>();
	const localFontNames = new Set<string>();
	const fontFiles: Record<string, string> = {};
	let needsFormatUrl = false;

	for (const statement of source.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const from = moduleOf(statement);
		const clause = statement.importClause;
		const specifier = statement.moduleSpecifier;
		const renamed = RENAMED[from];
		if (renamed) {
			edits.push({ end: specifier.getEnd(), start: specifier.getStart(source), text: `'${renamed}'` });
			if (from === 'next/cache') {
				findings.push({ file: path, message: '`next/cache`: pages render on each request, so revalidate calls do nothing and `unstable_cache` runs its function.', severity: 'converted' });
			}
			continue;
		}
		const component = COMPONENT_DEFAULTS[from];
		if (component && clause) {
			const local = clause.name?.text;
			if (from === 'next/link' && local) linkNames.add(local);
			const named: string[] = [];
			if (local) named.push(local === component ? component : `${component} as ${local}`);
			const bindings = clause.namedBindings;
			if (bindings && ts.isNamedImports(bindings)) {
				for (const element of bindings.elements) named.push(element.getText(source));
			}
			const typeOnly = clause.isTypeOnly ? 'type ' : '';
			edits.push({
				end: statement.getEnd(),
				start: statement.getStart(source),
				text: `import ${typeOnly}{ ${named.join(', ')} } from '${COMPONENTS}';`
			});
			continue;
		}
		if (from === 'next/font/google' && clause) {
			// `Inter` → `const Inter = googleFontFamily('Inter')`.
			const bindings = clause.namedBindings;
			const fonts = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
			const lines = [`import { googleFontFamily } from '${NEXT}/font';`];
			for (const element of fonts) {
				const family = (element.propertyName ?? element.name).text.replace(/_/g, ' ');
				lines.push(`const ${element.name.text} = googleFontFamily(${JSON.stringify(family)});`);
			}
			edits.push({ end: statement.getEnd(), start: statement.getStart(source), text: lines.join('\n') });
			continue;
		}
		if (from === 'next/font/local' && clause?.name) {
			localFontNames.add(clause.name.text);
			const local = clause.name.text;
			edits.push({ end: statement.getEnd(), start: statement.getStart(source), text: `import { ${local === 'localFont' ? 'localFont' : `localFont as ${local}`} } from '${NEXT}/font';` });
			continue;
		}
		if (from === 'next/head' && clause?.name) {
			headNames.add(clause.name.text);
			edits.push({ end: statement.getEnd(), start: statement.getStart(source), text: '' });
			continue;
		}
		const unsupported = Object.entries(UNSUPPORTED).find(([prefix]) => from === prefix || from.startsWith(`${prefix}/`));
		if (unsupported) findings.push({ file: path, message: `\`${from}\`: ${unsupported[1]}`, severity: 'manual' });
	}

	visit(source, (node) => {
		// localFont({ src: './fonts/Geist.woff2' }): the files move to public/.
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && localFontNames.has(node.expression.text)) {
			visit(node, (child) => {
				if (!ts.isStringLiteral(child) || !child.text.startsWith('.')) return;
				const property = child.parent;
				const isSource = ts.isPropertyAssignment(property) ? ['src', 'path'].includes(property.name.getText(source)) : ts.isArrayLiteralExpression(property);
				if (!isSource) return;
				const repoPath = joinRelative(path, child.text);
				const publicPath = `/next-fonts/${repoPath.replace(/^.*\//, '')}`;
				fontFiles[repoPath] = publicPath;
				edits.push({ end: child.getEnd(), start: child.getStart(source), text: JSON.stringify(publicPath) });
			});
		}
		// styled-jsx: `<style jsx>` is a plain `<style>` here (scoping is lost).
		if (ts.isJsxOpeningElement(node) && node.tagName.getText(source) === 'style') {
			const styledJsx = node.attributes.properties.filter((attribute) => ['global', 'jsx'].includes(attributeName(attribute) ?? ''));
			if (styledJsx.some((attribute) => attributeName(attribute) === 'jsx')) {
				for (const attribute of styledJsx) edits.push({ end: attribute.getEnd(), start: attribute.getFullStart(), text: '' });
				if (!styledJsx.some((attribute) => attributeName(attribute) === 'global')) {
					findings.push({ file: path, message: '`<style jsx>` became a plain `<style>`: its rules now apply to the whole page, not only this component.', severity: 'converted' });
				}
			}
		}
		if (ts.isIdentifier(node) && headNames.has(node.text)) {
			const parent = node.parent;
			const inTag =
				(ts.isJsxOpeningElement(parent) || ts.isJsxClosingElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
				parent.tagName === node;
			if (!inTag && !ts.isImportClause(parent)) {
				findings.push({ file: path, message: '`next/head`\'s `Head` is used outside JSX; it no longer exists.', severity: 'manual' });
			}
		}
		if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return;
		const name = tagName(node);
		if (headNames.has(name)) {
			if (ts.isJsxSelfClosingElement(node)) {
				edits.push({ end: node.getEnd(), start: node.getStart(source), text: '<></>' });
			} else {
				const opening = node.openingElement;
				const closing = node.closingElement;
				edits.push({ end: opening.getEnd(), start: opening.getStart(source), text: '<>' });
				edits.push({ end: closing.getEnd(), start: closing.getStart(source), text: '</>' });
			}

			return;
		}
		if (!linkNames.has(name)) return;
		const result = rewriteLink(node, source, path);
		edits.push(...result.edits);
		findings.push(...result.findings);
		if (result.formatsUrl) needsFormatUrl = true;
	});

	if (needsFormatUrl) {
		edits.push({ end: 0, start: 0, text: `import { formatNextUrl } from '${NEXT}/router';\n` });
	}
	const rewritten = applyEdits(text, edits);

	return { changed: rewritten !== text, findings, fontFiles, text: rewritten, usedHead: headNames.size > 0 };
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

const rewriteLink = (element: JsxTarget, source: TypeScript.SourceFile, path: string) => {
	const edits: TextEdit[] = [];
	const findings: NextFinding[] = [];
	let formatsUrl = false;
	const attributes = attributesOf(element);
	const named = new Map(attributes.flatMap((attribute) => {
		const name = attributeName(attribute);

		return name ? [[name, attribute] as const] : [];
	}));
	const as = named.get('as');
	const kept: string[] = [];
	for (const attribute of attributes) {
		const name = attributeName(attribute);
		if (name && LINK_DROPPED.has(name)) continue;
		if (name === 'as') continue;
		if (name === 'href' && ts.isJsxAttribute(attribute)) {
			const value = (as && ts.isJsxAttribute(as) ? as.initializer : undefined) ?? attribute.initializer;
			const expression = value && ts.isJsxExpression(value) ? value.expression : undefined;
			if (expression && ts.isObjectLiteralExpression(expression)) {
				formatsUrl = true;
				kept.push(`href={formatNextUrl(${expression.getText(source)})}`);
			} else kept.push(`href=${value?.getText(source) ?? '""'}`);
			continue;
		}
		if (name === 'prefetch' && ts.isJsxAttribute(attribute)) {
			const value = attribute.initializer;
			const off = value && ts.isJsxExpression(value) && value.expression?.kind === ts.SyntaxKind.FalseKeyword;
			kept.push(off ? 'prefetch="none"' : 'prefetch="viewport"');
			continue;
		}
		kept.push(attribute.getText(source));
	}

	if (ts.isJsxElement(element)) {
		const inner = meaningfulChildren(element);
		const only = inner.length === 1 ? inner[0] : undefined;
		if (only && (ts.isJsxElement(only) || ts.isJsxSelfClosingElement(only)) && tagName(only) === 'a') {
			// The `<a>` child's attributes join Link's (Link's own win) and
			// its tags go; what was inside it stays, edits and all.
			for (const attribute of attributesOf(only)) {
				const name = attributeName(attribute);
				if (name && (named.has(name) || name === 'href')) continue;
				kept.push(attribute.getText(source));
			}
			if (ts.isJsxElement(only)) {
				const { closingElement, openingElement } = only;
				edits.push({ end: openingElement.getEnd(), start: openingElement.getStart(source), text: '' });
				edits.push({ end: closingElement.getEnd(), start: closingElement.getStart(source), text: '' });
			} else edits.push({ end: only.getEnd(), start: only.getStart(source), text: '' });
		} else if (only && (ts.isJsxElement(only) || ts.isJsxSelfClosingElement(only)) && /^[A-Z]/.test(tagName(only)) && named.has('passHref')) {
			findings.push({
				file: path,
				message: `\`<Link passHref>\` around \`<${tagName(only)}>\`: Link now renders its own \`<a>\`; if \`${tagName(only)}\` renders one too, render its content instead.`,
				severity: 'manual'
			});
		}
	}

	const opening = ts.isJsxElement(element) ? element.openingElement : element;
	const tag = opening.tagName.getText(source);
	const attributeText = kept.length > 0 ? ` ${kept.join(' ')}` : '';
	edits.push({
		end: opening.getEnd(),
		start: opening.getStart(source),
		text: ts.isJsxSelfClosingElement(element) ? `<${tag}${attributeText} />` : `<${tag}${attributeText}>`
	});

	return { edits, findings, formatsUrl };
};
