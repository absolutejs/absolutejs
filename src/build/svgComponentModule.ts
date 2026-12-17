import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { linkAngular } from './angularLinkerPlugin';
import {
	angularSvgModule,
	angularSvgSelector,
	parseSvg,
	reactSvgModule,
	SVG_COMPONENT_QUERY,
	type SvgFramework,
	svelteSvgSource,
	vueSvgModule
} from './svgComponent';

/* Where `./logo.svg?component` comes from and what it becomes: the
 * framework of the file importing it decides which component the SVG is.
 * The build plugin (build/assetUrlPlugin.ts), the dev module server and
 * the type declarations all read it from here. */

/** The framework directories a project configures, where it has them. */
export type SvgComponentDirectories = Partial<
	Record<SvgFramework, string | undefined>
>;

const FRAMEWORKS: readonly SvgFramework[] = [
	'angular',
	'react',
	'svelte',
	'vue'
];

/* The compilers write a framework's components under
 * `.absolutejs/generated/<framework>/` (or `<framework>-islands/`), and
 * production's island renders under `.absolutejs/islands/<framework>/`,
 * and import the SVG from there. */
const GENERATED_FRAMEWORK =
	/[\\/]\.absolutejs[\\/](?:generated|islands)[\\/](angular|svelte|vue)(?:-[a-z-]+)?[\\/]/;

const isFramework = (value: string | undefined): value is SvgFramework =>
	value !== undefined && FRAMEWORKS.some((framework) => framework === value);

const isWithin = (directory: string, path: string) => {
	const rel = relative(resolve(directory), path);

	return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

const svelteCompiler = async () => import('svelte/compiler');

const angularVersion = (from: string) => {
	try {
		const manifest: unknown = JSON.parse(
			readFileSync(
				Bun.resolveSync('@angular/core/package.json', from),
				'utf-8'
			)
		);
		const version =
			typeof manifest === 'object' && manifest !== null
				? Reflect.get(manifest, 'version')
				: undefined;

		return typeof version === 'string' ? version : '0.0.0';
	} catch {
		return '0.0.0';
	}
};

/** The framework whose component an SVG imported by `importer` becomes, or
 *  undefined for a file of none (HTML, HTMX, plain server code). */
export const svgComponentFrameworkOf = (
	importer: string,
	directories: SvgComponentDirectories = {}
) => {
	const [, generated] = GENERATED_FRAMEWORK.exec(importer) ?? [];
	if (isFramework(generated)) return generated;
	if (/\.svelte(?:\.[jt]s)?$/.test(importer)) return 'svelte';
	if (importer.endsWith('.vue')) return 'vue';
	const configured = FRAMEWORKS.find((framework) => {
		const directory = directories[framework];

		return directory !== undefined && isWithin(directory, importer);
	});
	if (configured) return configured;
	if (/\.[jt]sx$/.test(importer)) return 'react';

	return undefined;
};

/** The path a `?component` import resolves to: the SVG on disk, with the
 *  framework, so two frameworks importing one file get two modules. */
export const svgComponentPath = (svgPath: string, framework: SvgFramework) =>
	`${svgPath}${SVG_COMPONENT_QUERY}=${framework}`;

const SVG_COMPONENT_PATH = /^(.*\.svg)\?component=(angular|react|svelte|vue)$/i;

/** The SVG and framework a resolved `?component` path names. */
export const parseSvgComponentPath = (path: string) => {
	const [, svgPath, framework] = SVG_COMPONENT_PATH.exec(path) ?? [];
	if (svgPath === undefined || !isFramework(framework)) return undefined;

	return { framework, svgPath };
};

/** The error for a `?component` import from a file of no framework. */
export const svgComponentImporterError = (importer: string, spec: string) =>
	new Error(
		`${importer} imports ${spec}, but it is not a React, Svelte, Vue or Angular file, so there is no component for the SVG to become. Import it without ?component for its URL.`
	);

/** The JavaScript module an SVG is as a component of `framework`: the
 *  server's form when `server`, the browser's otherwise. */
export const svgComponentModule = async (
	svgPath: string,
	framework: SvgFramework,
	server: boolean
) => {
	const parsed = parseSvg(readFileSync(svgPath, 'utf-8'));
	if (framework === 'react') return reactSvgModule(parsed);
	if (framework === 'vue') return vueSvgModule(parsed);
	if (framework === 'svelte') {
		const { compile } = await svelteCompiler();

		return compile(svelteSvgSource(parsed), {
			filename: svgPath,
			generate: server ? 'server' : 'client'
		}).js.code;
	}
	const source = angularSvgModule(
		parsed,
		basename(svgPath),
		angularVersion(dirname(svgPath))
	);

	return (await linkAngular(svgPath, source, false)) ?? source;
};

const SVG_ATTRIBUTES: Record<Exclude<SvgFramework, 'angular'>, string> = {
	react: "import('react').FunctionComponent<import('react').SVGProps<SVGSVGElement>>",
	svelte: "import('svelte').Component<import('svelte/elements').SVGAttributes<SVGSVGElement>>",
	vue: "import('vue').FunctionalComponent<import('vue').SVGAttributes>"
};

/** Type declarations for the `?component` imports of a project: one per
 *  SVG file name, typed for the frameworks that import it. Angular's is a
 *  component class with its metadata, which Angular's compiler reads
 *  (`imports: [Logo]`, `<logo-svg>`); the others are typed as their
 *  framework types a component taking SVG attributes. */
export const svgComponentDeclarations = (
	imports: ReadonlyMap<string, ReadonlySet<SvgFramework>>
) =>
	[...imports]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([fileName, frameworks]) => {
			const pattern = JSON.stringify(
				`*/${fileName}${SVG_COMPONENT_QUERY}`
			);
			if (frameworks.has('angular'))
				return `declare module ${pattern} {\n\timport * as i0 from '@angular/core';\n\tclass SvgComponent {\n\t\tstatic ɵfac: i0.ɵɵFactoryDeclaration<SvgComponent, never>;\n\t\tstatic ɵcmp: i0.ɵɵComponentDeclaration<SvgComponent, ${JSON.stringify(angularSvgSelector(fileName))}, never, {}, {}, never, never, true, never>;\n\t}\n\texport default SvgComponent;\n}\n`;
			const type = FRAMEWORKS.filter(
				(framework): framework is Exclude<SvgFramework, 'angular'> =>
					framework !== 'angular' && frameworks.has(framework)
			)
				.map((framework) => SVG_ATTRIBUTES[framework])
				.join(' & ');

			return `declare module ${pattern} {\n\tconst component: ${type};\n\texport default component;\n}\n`;
		})
		.join('\n');

const SVG_COMPONENT_IMPORT =
	/(?:from|import)\s*["']([^"']+\.svg)\?component["']/g;

/** The `?component` imports in `source`, by SVG file name. */
export const svgComponentImportsIn = (source: string) =>
	[...source.matchAll(SVG_COMPONENT_IMPORT)]
		.map(([, spec]) => spec)
		.filter((spec): spec is string => spec !== undefined)
		.map((spec) => basename(spec));
