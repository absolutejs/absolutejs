import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { build as bunBuild, type BuildArtifact, type BunPlugin } from 'bun';
import { isStylePath } from './stylePreprocessor';

/* Stylesheets of React Server Components pages and file routes
 * (docs/REACT_SERVER_COMPONENTS_PLAN.md, Phase 5).
 *
 * The RSC passes already bundle every stylesheet a server or client
 * component imports (a CSS module's class names come from there), but
 * Bun writes one CSS bundle per entry, which repeats a shared stylesheet
 * in every page's bundle. So the stylesheets are found from the passes'
 * import graphs instead:
 *
 *  - a page's server graph (the react-server pass) up to each "use client"
 *    module, which that pass only sees as a client reference;
 *  - from there, the client module's own graph in the SSR pass, which
 *    bundles every client module's real source.
 *
 * Each stylesheet found is then built once, as its own asset, through the
 * app's style pipeline (preprocessors, PostCSS, prefixing), and a page
 * links the assets of the stylesheets its own graph imports, in import
 * order. */

type ImportGraph = Map<string, string[]>;

type MetafileInputs = Record<
	string,
	{ imports: Array<{ external?: boolean; path: string }> }
>;

/* Where a stylesheet's generated entry goes: its path from the project,
 * with any `..` kept inside the folder. */
const wrapperPathFor = (
	stylesDir: string,
	projectRoot: string,
	source: string
) => {
	const fromProject = relative(projectRoot, source)
		.replace(/\\/g, '/')
		.split('/')
		.map((segment) => (segment === '..' ? '__parent__' : segment))
		.join('/');

	return join(stylesDir, `${fromProject}.ts`);
};

type StyleBuildOptions = {
	buildPath: string;
	generatedDir: string;
	isDev: boolean;
	plugin: BunPlugin;
	projectRoot: string;
	sources: string[];
};

export type ReactServerStyleAsset = {
	/** Where the asset was written. */
	path: string;
	/** The URL it is served at. */
	url: string;
};

export const REACT_SERVER_STYLES_OUTPUT_DIR = join('react', 'rsc', 'css');

const toWebPath = (buildPath: string, path: string) =>
	`/${relative(buildPath, path).replace(/\\/g, '/')}`;

/** Builds each stylesheet into its own hashed asset. Each one is imported
 *  from a generated module, so it goes through exactly what the RSC passes
 *  did with it (a CSS module keeps the class names they gave it); only the
 *  CSS of the build is kept. */
export const buildReactServerStyles = async ({
	buildPath,
	generatedDir,
	isDev,
	plugin,
	projectRoot,
	sources
}: StyleBuildOptions) => {
	const assets = new Map<string, ReactServerStyleAsset>();
	if (sources.length === 0)
		return { assets, logs: [], outputPaths: [], success: true };
	const stylesDir = join(generatedDir, 'styles');
	const sourceByWrapper = new Map<string, string>();
	for (const source of sources) {
		const wrapper = wrapperPathFor(stylesDir, projectRoot, source);
		mkdirSync(dirname(wrapper), { recursive: true });
		writeFileSync(wrapper, `import ${JSON.stringify(source)};\n`);
		sourceByWrapper.set(resolve(wrapper), source);
	}
	const outdir = join(buildPath, REACT_SERVER_STYLES_OUTPUT_DIR);
	const result = await bunBuild({
		entrypoints: [...sourceByWrapper.keys()],
		metafile: true,
		minify: !isDev,
		naming: '[dir]/[name].[hash].[ext]',
		outdir,
		plugins: [plugin],
		root: stylesDir,
		target: 'browser',
		throw: false
	});
	if (!result.success)
		return {
			assets,
			logs: result.logs,
			outputPaths: [],
			success: false
		};
	const cwd = process.cwd();
	for (const output of Object.values(result.metafile?.outputs ?? {})) {
		if (!output.entryPoint || !output.cssBundle) continue;
		const source = sourceByWrapper.get(resolve(cwd, output.entryPoint));
		if (!source) continue;
		const path = resolve(outdir, output.cssBundle);
		assets.set(source, { path, url: toWebPath(buildPath, path) });
	}
	// The generated modules' own (empty) scripts are never served.
	const isStyleOutput = (artifact: BuildArtifact) =>
		extname(artifact.path) === '.css';
	for (const artifact of result.outputs)
		if (!isStyleOutput(artifact)) rmSync(artifact.path, { force: true });

	return {
		assets,
		logs: result.logs,
		outputPaths: result.outputs
			.filter(isStyleOutput)
			.map((artifact) => artifact.path),
		success: true
	};
};

/** The stylesheets `entry` imports, in the order a bundler would emit
 *  them: depth first through each module's imports in source order, a
 *  stylesheet at its first import. A client module (`clientModules`) is
 *  followed through `clientGraph`, where its real source was bundled.
 *  A stylesheet's own `@import`s are not followed: they are part of its
 *  asset. */
export const collectEntryStyles = (
	entry: string,
	serverGraph: ImportGraph,
	clientGraph: ImportGraph,
	clientModules: ReadonlySet<string>
) => {
	const styles = new Set<string>();
	const visited = new Set<string>();
	const visit = (path: string, fromClientGraph: boolean) => {
		const inClientGraph = fromClientGraph || clientModules.has(path);
		const key = `${inClientGraph ? 'client' : 'server'}:${path}`;
		if (visited.has(key)) return;
		visited.add(key);
		const graph = inClientGraph ? clientGraph : serverGraph;
		for (const imported of graph.get(path) ?? []) {
			if (isStylePath(imported)) styles.add(imported);
			else visit(imported, inClientGraph);
		}
	};
	visit(entry, false);

	return [...styles];
};

/** A Bun metafile's inputs as absolute paths: Bun writes them relative to
 *  the working directory. */
export const importGraphOf = (
	inputs: MetafileInputs | undefined,
	cwd = process.cwd()
) => {
	const graph: ImportGraph = new Map();
	for (const [path, input] of Object.entries(inputs ?? {}))
		graph.set(
			resolve(cwd, path),
			input.imports
				.filter((entry) => entry.external !== true)
				.map((entry) => resolve(cwd, entry.path))
		);

	return graph;
};
