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

const literalObject = (node: TypeScript.ObjectLiteralExpression) => {
	const result: Record<string, unknown> = {};
	for (const property of node.properties) {
		if (!ts.isPropertyAssignment(property)) return NOT_LITERAL;
		const value = literalValue(property.initializer);
		if (value === NOT_LITERAL) return NOT_LITERAL;
		result[property.name.getText().replace(/^['"]|['"]$/g, '')] = value;
	}

	return result;
};

const literalValue = (node: TypeScript.Expression | undefined): unknown => {
	if (!node) return undefined;
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
		return node.text;
	if (ts.isNumericLiteral(node)) return Number(node.text);
	if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
	if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
	if (ts.isArrayLiteralExpression(node)) {
		const values = node.elements.map((element) => literalValue(element));

		return values.includes(NOT_LITERAL) ? NOT_LITERAL : values;
	}
	if (ts.isObjectLiteralExpression(node)) return literalObject(node);

	return NOT_LITERAL;
};
const NOT_LITERAL = Symbol('not literal');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/* The body of a `redirects() { … }` method or a `redirects: () => …` property. */
const functionBodyOf = (node: TypeScript.Node) => {
	if (ts.isMethodDeclaration(node)) return node.body;
	if (!ts.isPropertyAssignment(node)) return undefined;
	const { initializer } = node;

	return ts.isArrowFunction(initializer) ||
		ts.isFunctionExpression(initializer)
		? initializer.body
		: undefined;
};

/* The array a `redirects() { return [...] }` (or arrow) gives. */
const returnedArray = (node: TypeScript.Node) => {
	const body = functionBodyOf(node);
	if (!body) return NOT_LITERAL;
	if (!ts.isBlock(body)) return literalValue(body);
	const returns = body.statements.filter(ts.isReturnStatement);

	return returns.length === 1
		? literalValue(returns[0]?.expression)
		: NOT_LITERAL;
};

/* Next's path patterns in the router's language. */
const toPattern = (path: string) =>
	path
		.replace(/:([A-Za-z_]\w*)[*+]$/, '*')
		.replace(/:([A-Za-z_]\w*)\*(?=\/|$)/g, '*')
		.replace(/\/\(\.\*\)$/, '/*');

const isPlainRule = (rule: unknown): rule is Record<string, unknown> =>
	typeof rule === 'object' &&
	rule !== null &&
	!('has' in rule) &&
	!('missing' in rule) &&
	!('locale' in rule);

const configObject = (source: TypeScript.SourceFile) => {
	let found: TypeScript.ObjectLiteralExpression | undefined;
	const consider = (node: TypeScript.Node | undefined) => {
		if (found || !node) return;
		if (ts.isObjectLiteralExpression(node)) found = node;
		else if (ts.isCallExpression(node)) node.arguments.forEach(consider);
		else if (
			ts.isParenthesizedExpression(node) ||
			ts.isAsExpression(node) ||
			ts.isSatisfiesExpression(node)
		)
			consider(node.expression);
		else if (ts.isArrowFunction(node) && !ts.isBlock(node.body))
			consider(node.body);
	};
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		statement.declarationList.declarations
			.filter((declaration) =>
				/config/i.test(declaration.name.getText(source))
			)
			.forEach((declaration) => consider(declaration.initializer));
	}
	for (const statement of source.statements) {
		if (ts.isExportAssignment(statement)) consider(statement.expression);
		if (
			ts.isExpressionStatement(statement) &&
			ts.isBinaryExpression(statement.expression) &&
			statement.expression.left.getText(source) === 'module.exports'
		)
			consider(statement.expression.right);
	}

	return found;
};

/* A literal as config source: JSON with bare keys. */
const asSource = (value: unknown) =>
	JSON.stringify(value).replace(/"([A-Za-z_]\w*)":/g, '$1: ');

type Unconverted = (key: string, why: string) => void;
type RuleKey = 'headers' | 'redirects' | 'rewrites';

const isRuleKey = (key: string): key is RuleKey =>
	key === 'redirects' || key === 'rewrites' || key === 'headers';

const headersOf = (headers: unknown) =>
	Object.fromEntries(
		(Array.isArray(headers) ? headers : [])
			.filter(isRecord)
			.map((header) => [header.key, header.value])
	);

const redirectStatusOf = (rule: Record<string, unknown>) => {
	if (typeof rule.statusCode === 'number') return rule.statusCode;

	return rule.permanent === false ? 307 : 308;
};

/* One `redirects`/`rewrites`/`headers` rule as router config source, or
 * undefined (and a finding) when it has no counterpart. */
const convertRule = (key: RuleKey, rule: unknown, unconverted: Unconverted) => {
	if (!isPlainRule(rule) || typeof rule.source !== 'string') {
		unconverted(
			key,
			`a rule with \`has\`/\`missing\`/\`locale\` conditions: ${asSource(rule)}. Write it as an Elysia route.`
		);

		return undefined;
	}
	const from = toPattern(rule.source);
	if (key === 'headers')
		return `{ path: ${asSource(from)}, headers: ${asSource(headersOf(rule.headers))} }`;
	const destination =
		typeof rule.destination === 'string'
			? toPattern(rule.destination)
			: '/';
	if (key === 'rewrites' && /^https?:/.test(destination)) {
		unconverted(
			key,
			`an external rewrite (${rule.source} → ${destination}) is a proxy here; write it as an Elysia route that fetches it.`
		);

		return undefined;
	}
	if (key === 'rewrites')
		return `{ from: ${asSource(from)}, to: ${asSource(destination)} }`;
	const status = redirectStatusOf(rule);

	return `{ from: ${asSource(from)}, to: ${asSource(destination)}${status === 308 ? '' : `, status: ${status}`} }`;
};

const convertRules = (
	key: RuleKey,
	property: TypeScript.ObjectLiteralElementLike,
	unconverted: Unconverted
) => {
	const rules = returnedArray(property);
	if (!Array.isArray(rules)) {
		unconverted(
			key,
			`not a literal array (or a beforeFiles/afterFiles object); write it as \`${key}\` in absolute.config.ts.`
		);

		return undefined;
	}
	const converted = rules.flatMap(
		(rule: unknown) => convertRule(key, rule, unconverted) ?? []
	);

	return converted.length > 0
		? `${key}: [\n\t\t${converted.join(',\n\t\t')}\n\t]`
		: undefined;
};

const KNOWN_IMAGE_KEYS = new Set([
	'deviceSizes',
	'formats',
	'imageSizes',
	'minimumCacheTTL',
	'remotePatterns'
]);

const convertImages = (
	property: TypeScript.PropertyAssignment,
	unconverted: Unconverted
) => {
	const images = literalValue(property.initializer);
	if (!isRecord(images)) {
		unconverted(
			'images',
			'not a literal object; set `images` in absolute.config.ts.'
		);

		return undefined;
	}
	const { domains, formats, remotePatterns, unoptimized, loader, ...rest } =
		images;
	const config: Record<string, unknown> = { ...rest };
	const patterns = [
		...(Array.isArray(domains) ? domains : []).map((hostname: unknown) => ({
			hostname
		})),
		...(Array.isArray(remotePatterns) ? remotePatterns : [])
	];
	if (patterns.length > 0) config.remotePatterns = patterns;
	if (Array.isArray(formats))
		config.formats = formats.map((format) =>
			String(format).replace('image/', '')
		);
	if (unoptimized || loader)
		unconverted(
			'images',
			`\`${unoptimized ? 'unoptimized' : 'loader'}\` has no counterpart: images are optimized by the server.`
		);
	for (const name of Object.keys(config)) {
		if (KNOWN_IMAGE_KEYS.has(name)) continue;
		unconverted('images', `\`${name}\` has no counterpart.`);
		Reflect.deleteProperty(config, name);
	}

	return Object.keys(config).length > 0
		? `images: ${asSource(config)}`
		: undefined;
};

const UNSUPPORTED: Record<string, string> = {
	env: 'inline values: set them in .env (NEXT_PUBLIC_* reach the browser through `publicEnv`).',
	experimental: 'experimental Next flags have no counterpart.',
	i18n: 'locale routing (locale-prefixed paths, detection) has no automatic counterpart; data functions get `defaultLocale` as their `locale`. See the i18n docs.',
	output: '`output: "export"` is `absolute export`; `standalone` is `absolute compile`.',
	trailingSlash: 'URLs are served with and without a trailing slash.',
	transpilePackages: 'Bun compiles dependencies as they are; drop it.',
	webpack:
		'a webpack customization; Bun builds the app, so redo it as a Bun plugin if it is still needed.'
};

/* Page extensions a route already has: scripts, and MDX (`@next/mdx`). */
const ROUTE_EXTENSIONS = new Set(['js', 'jsx', 'md', 'mdx', 'ts', 'tsx']);

/* `pageExtensions` adding only MDX, and `experimental: { mdxRs }`, are
 * what `@next/mdx` needs; an `.mdx` route needs neither. */
const onlyEnablesMdx = (
	key: string,
	property: TypeScript.ObjectLiteralElementLike
) => {
	if (!ts.isPropertyAssignment(property)) return false;
	const value = literalValue(property.initializer);
	if (key === 'pageExtensions')
		return (
			Array.isArray(value) &&
			value.every((extension) => ROUTE_EXTENSIONS.has(String(extension)))
		);

	return (
		key === 'experimental' &&
		ts.isObjectLiteralExpression(property.initializer) &&
		property.initializer.properties.length > 0 &&
		property.initializer.properties.every(
			(flag) =>
				flag.name?.getText().replace(/^['"]|['"]$/g, '') === 'mdxRs'
		)
	);
};

const convertProperty = (
	key: string,
	property: TypeScript.ObjectLiteralElementLike,
	unconverted: Unconverted
) => {
	if (isRuleKey(key)) return convertRules(key, property, unconverted);
	if (onlyEnablesMdx(key, property)) return undefined;
	if (key === 'images' && ts.isPropertyAssignment(property))
		return convertImages(property, unconverted);
	unconverted(key, UNSUPPORTED[key] ?? 'no counterpart; review it.');

	return undefined;
};

export const convertNextConfig = (
	path: string,
	text: string
): ConfigConversion => {
	const source = parseSource(path, text);
	const object = configObject(source);
	const findings: NextFinding[] = [];
	const entries: string[] = [];
	if (!object) {
		return {
			complete: false,
			entries,
			findings: [
				{
					file: path,
					message:
						'next.config does not export an object literal; review it by hand.',
					severity: 'manual'
				}
			]
		};
	}
	let complete = true;
	const unconverted = (key: string, why: string) => {
		complete = false;
		findings.push({
			file: path,
			message: `\`${key}\`: ${why}`,
			severity: 'manual'
		});
	};

	for (const property of object.properties) {
		const key =
			property.name?.getText(source).replace(/^['"]|['"]$/g, '') ??
			'(spread)';
		if (DROPPED.has(key)) continue;
		const basePath =
			key === 'basePath' && ts.isPropertyAssignment(property)
				? literalValue(property.initializer)
				: undefined;
		const entry =
			typeof basePath === 'string'
				? `basePath: ${asSource(basePath)}`
				: convertProperty(key, property, unconverted);
		if (entry) entries.push(entry);
	}

	return { complete, entries, findings };
};

export type NextI18n = { defaultLocale: string; locales: string[] };

/** next.config's `i18n`, when it is literal: what Next's data functions
 *  are given as `locale`, `locales` and `defaultLocale`. */
export const nextI18nOf = (path: string, text: string) => {
	const object = configObject(parseSource(path, text));
	const property = object?.properties.find(
		(element) =>
			ts.isPropertyAssignment(element) &&
			element.name.getText().replace(/^['"]|['"]$/g, '') === 'i18n'
	);
	const value =
		property && ts.isPropertyAssignment(property)
			? literalValue(property.initializer)
			: undefined;
	if (!isRecord(value)) return undefined;
	const { defaultLocale, locales } = value;
	if (typeof defaultLocale !== 'string' || !Array.isArray(locales))
		return undefined;
	const i18n: NextI18n = {
		defaultLocale,
		locales: locales.filter(
			(locale): locale is string => typeof locale === 'string'
		)
	};

	return i18n;
};
