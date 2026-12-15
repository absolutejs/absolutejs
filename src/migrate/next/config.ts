/* next.config → absolute.config.ts, read statically (the config is never
 * run). What has a counterpart is written as config entries; what
 * doesn't is reported, and then next.config stays for review.
 *
 * - `redirects()`, `rewrites()`, `headers()` returning literal arrays →
 *   `redirects`, `rewrites`, `headers` (ROUTING_RULES.md). `:path*` is `*`;
 *   `permanent` is 308/307. `has`/`missing` conditions and external
 *   rewrite destinations are reported.
 * - `basePath` → `basePath`.
 * - `images.domains` / `images.remotePatterns` → `images.remotePatterns`;
 *   `formats`, `deviceSizes`, `imageSizes`, `minimumCacheTTL` carry over.
 * - Settings with nothing to do here (reactStrictMode, swcMinify, eslint…)
 *   are dropped. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { type NextFinding, parseSource } from './source';

const DROPPED = new Set([
	'compress',
	'eslint',
	'generateEtags',
	'poweredByHeader',
	'productionBrowserSourceMaps',
	'reactStrictMode',
	'swcMinify',
	'typescript'
]);

export type ConfigConversion = {
	/** `key: value` lines for absolute.config.ts. */
	entries: string[];
	findings: NextFinding[];
	/** Everything in next.config had a counterpart (or none was needed). */
	complete: boolean;
};

const literalValue = (node: TypeScript.Expression | undefined): unknown => {
	if (!node) return undefined;
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (ts.isNumericLiteral(node)) return Number(node.text);
	if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
	if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
	if (ts.isArrayLiteralExpression(node)) {
		const values = node.elements.map((element) => literalValue(element));

		return values.includes(NOT_LITERAL) ? NOT_LITERAL : values;
	}
	if (ts.isObjectLiteralExpression(node)) {
		const result: Record<string, unknown> = {};
		for (const property of node.properties) {
			if (!ts.isPropertyAssignment(property)) return NOT_LITERAL;
			const value = literalValue(property.initializer);
			if (value === NOT_LITERAL) return NOT_LITERAL;
			result[property.name.getText().replace(/^['"]|['"]$/g, '')] = value;
		}

		return result;
	}

	return NOT_LITERAL;
};
const NOT_LITERAL = Symbol('not literal');

/* The array a `redirects() { return [...] }` (or arrow) gives. */
const returnedArray = (node: TypeScript.Node): unknown => {
	let body: TypeScript.Node | undefined;
	if (ts.isMethodDeclaration(node)) body = node.body;
	else if (ts.isPropertyAssignment(node)) {
		const value = node.initializer;
		if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) body = value.body;
	}
	if (!body) return NOT_LITERAL;
	if (!ts.isBlock(body)) return literalValue(body as TypeScript.Expression);
	const returns = body.statements.filter(ts.isReturnStatement);

	return returns.length === 1 ? literalValue(returns[0]?.expression) : NOT_LITERAL;
};

/* Next's path patterns in the router's language. */
const toPattern = (path: string) => path.replace(/:([A-Za-z_]\w*)[*+]$/, '*').replace(/:([A-Za-z_]\w*)\*(?=\/|$)/g, '*').replace(/\/\(\.\*\)$/, '/*');

const isPlainRule = (rule: unknown): rule is Record<string, unknown> =>
	typeof rule === 'object' && rule !== null && !('has' in rule) && !('missing' in rule) && !('locale' in rule);

const configObject = (source: TypeScript.SourceFile) => {
	let found: TypeScript.ObjectLiteralExpression | undefined;
	const consider = (node: TypeScript.Node | undefined) => {
		if (found || !node) return;
		if (ts.isObjectLiteralExpression(node)) found = node;
		else if (ts.isCallExpression(node)) node.arguments.forEach(consider);
		else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) consider(node.expression);
		else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) consider(node.body);
	};
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const declaration of statement.declarationList.declarations) {
			if (/config/i.test(declaration.name.getText(source))) consider(declaration.initializer);
		}
	}
	for (const statement of source.statements) {
		if (ts.isExportAssignment(statement)) consider(statement.expression);
		if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.left.getText(source) === 'module.exports') consider(statement.expression.right);
	}

	return found;
};

/* A literal as config source: JSON with bare keys. */
const js = (value: unknown) => JSON.stringify(value).replace(/"([A-Za-z_]\w*)":/g, '$1: ');

export const convertNextConfig = (path: string, text: string): ConfigConversion => {
	const source = parseSource(path, text);
	const object = configObject(source);
	const findings: NextFinding[] = [];
	const entries: string[] = [];
	if (!object) {
		return { complete: false, entries, findings: [{ file: path, message: 'next.config does not export an object literal; review it by hand.', severity: 'manual' }] };
	}
	let complete = true;
	const unconverted = (key: string, why: string) => {
		complete = false;
		findings.push({ file: path, message: `\`${key}\`: ${why}`, severity: 'manual' });
	};

	for (const property of object.properties) {
		const key = property.name?.getText(source).replace(/^['"]|['"]$/g, '') ?? '(spread)';
		if (DROPPED.has(key)) continue;
		if (key === 'basePath' && ts.isPropertyAssignment(property) && typeof literalValue(property.initializer) === 'string') {
			entries.push(`basePath: ${js(literalValue(property.initializer))}`);
			continue;
		}
		if (key === 'redirects' || key === 'rewrites' || key === 'headers') {
			const rules = returnedArray(property);
			if (!Array.isArray(rules)) {
				unconverted(key, `not a literal array (or a beforeFiles/afterFiles object); write it as \`${  key  }\` in absolute.config.ts.`);
				continue;
			}
			const converted: string[] = [];
			for (const rule of rules) {
				if (!isPlainRule(rule) || typeof rule.source !== 'string') {
					unconverted(key, `a rule with \`has\`/\`missing\`/\`locale\` conditions: ${js(rule)}. Write it as an Elysia route.`);
					continue;
				}
				const from = toPattern(rule.source);
				if (key === 'headers') {
					const headers = Object.fromEntries(((rule.headers as { key: string; value: string }[] | undefined) ?? []).map((header) => [header.key, header.value]));
					converted.push(`{ path: ${js(from)}, headers: ${js(headers)} }`);
					continue;
				}
				const destination = typeof rule.destination === 'string' ? toPattern(rule.destination) : '/';
				if (key === 'rewrites') {
					if (/^https?:/.test(destination)) {
						unconverted(key, `an external rewrite (${rule.source} → ${destination}) is a proxy here; write it as an Elysia route that fetches it.`);
						continue;
					}
					converted.push(`{ from: ${js(from)}, to: ${js(destination)} }`);
					continue;
				}
				const status = typeof rule.statusCode === 'number' ? rule.statusCode : rule.permanent === false ? 307 : 308;
				converted.push(`{ from: ${js(from)}, to: ${js(destination)}${status === 308 ? '' : `, status: ${status}`} }`);
			}
			if (converted.length > 0) entries.push(`${key}: [\n\t\t${converted.join(',\n\t\t')}\n\t]`);
			continue;
		}
		if (key === 'images' && ts.isPropertyAssignment(property)) {
			const images = literalValue(property.initializer);
			if (images === NOT_LITERAL || typeof images !== 'object' || images === null) {
				unconverted(key, 'not a literal object; set `images` in absolute.config.ts.');
				continue;
			}
			const { domains, formats, remotePatterns, unoptimized, loader, ...rest } = images as Record<string, unknown>;
			const config: Record<string, unknown> = { ...rest };
			const patterns = [
				...((domains as string[] | undefined) ?? []).map((hostname) => ({ hostname })),
				...((remotePatterns as Record<string, unknown>[] | undefined) ?? [])
			];
			if (patterns.length > 0) config.remotePatterns = patterns;
			if (Array.isArray(formats)) config.formats = formats.map((format) => String(format).replace('image/', ''));
			if (unoptimized || loader) unconverted('images', `\`${unoptimized ? 'unoptimized' : 'loader'}\` has no counterpart: images are optimized by the server.`);
			const known = new Set(['deviceSizes', 'formats', 'imageSizes', 'minimumCacheTTL', 'remotePatterns']);
			for (const name of Object.keys(config)) if (!known.has(name)) {
				unconverted('images', `\`${name}\` has no counterpart.`);
				Reflect.deleteProperty(config, name);
			}
			if (Object.keys(config).length > 0) entries.push(`images: ${js(config)}`);
			continue;
		}
		const why: Record<string, string> = {
			env: 'inline values: set them in .env (NEXT_PUBLIC_* reach the browser through `publicEnv`).',
			experimental: 'experimental Next flags have no counterpart.',
			i18n: 'locale routing has no automatic counterpart; see the i18n docs.',
			output: '`output: "export"` is `absolute export`; `standalone` is `absolute compile`.',
			trailingSlash: 'URLs are served with and without a trailing slash.',
			transpilePackages: 'Bun compiles dependencies as they are; drop it.',
			webpack: 'a webpack customization; Bun builds the app, so redo it as a Bun plugin if it is still needed.'
		};
		unconverted(key, why[key] ?? 'no counterpart; review it.');
	}

	return { complete, entries, findings };
};
