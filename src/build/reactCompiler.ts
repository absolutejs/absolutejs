import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { BunPlugin } from 'bun';
import type { ReactCompilerConfig } from '../../types/build';

/* React Compiler (`babel-plugin-react-compiler`) memoizes components and
 * hooks at build time, so a project stops writing `useMemo`, `useCallback`
 * and `memo` by hand. It exists only as a Babel plugin, and Bun runs no
 * Babel plugins, so this runs Babel with that one plugin over each of the
 * project's own `.jsx`/`.tsx` files, before Bun transpiles them. Babel is
 * asked to parse and print only: TypeScript and JSX come out as they went
 * in, so Bun's own transpiling (and Fast Refresh in dev) is unchanged.
 *
 * Opt-in (`react: { compiler: true }`), and both packages are optional
 * peers loaded from the PROJECT, so nobody who leaves it off installs or
 * loads Babel. React 19 ships the runtime the output imports
 * (`react/compiler-runtime`).
 *
 * Browser code only. The compiler changes when a component re-renders,
 * which a server render (one pass, no re-renders) never sees, and the
 * markup is the same either way, so the server render is left alone. */

type BabelTransformSync = (
	source: string,
	options: Record<string, unknown>
) => { code?: string | null } | null;

type CompilerState = {
	options: Record<string, unknown>;
	plugin: unknown;
	transform: BabelTransformSync;
};

const REQUIRED_PACKAGES = ['babel-plugin-react-compiler', '@babel/core'];

/* The app's own React files (not a package's): packages ship compiled
 * output, and the compiler's guidance is to compile libraries when they
 * are published, not in each app that installs them. */
export const REACT_COMPILER_FILE = /^(?!.*[\\/]node_modules[\\/]).*\.[jt]sx$/;

let configured: ReactCompilerConfig | undefined;
let configuredRoot = process.cwd();
let state: CompilerState | undefined;
const cache = new Map<string, string>();
const CACHE_LIMIT = 2000;

const optionsOf = (config: ReactCompilerConfig | undefined) => {
	if (config === undefined || config === false) return undefined;
	if (config === true) return {};

	return { ...config };
};

/** Sets whether, and how, React files are compiled for the rest of this
 *  process. The build and the dev server call it with `react.compiler`. */
export const configureReactCompiler = (
	config: ReactCompilerConfig | undefined,
	projectRoot = process.cwd()
) => {
	const changed =
		JSON.stringify(config) !== JSON.stringify(configured) ||
		projectRoot !== configuredRoot;
	configured = config;
	configuredRoot = projectRoot;
	if (!changed) return;
	state = undefined;
	cache.clear();
};

export const isReactCompilerEnabled = () => optionsOf(configured) !== undefined;

const missingPackagesError = (cause: unknown) => {
	const error = new Error(
		'`react.compiler` is on, but React Compiler could not be loaded. ' +
			`Install it in the project: bun add -d ${REQUIRED_PACKAGES.join(' ')}`
	);
	error.cause = cause;

	return error;
};

const loadCompiler = (options: Record<string, unknown>) => {
	if (state) return state;
	// Resolved from the project, where the packages are installed.
	const projectRequire = createRequire(join(configuredRoot, 'package.json'));
	try {
		const babel = projectRequire('@babel/core');
		const pluginModule = projectRequire('babel-plugin-react-compiler');
		state = {
			options,
			plugin: pluginModule.default ?? pluginModule,
			transform: babel.transformSync
		};
	} catch (cause) {
		throw missingPackagesError(cause);
	}

	return state;
};

/* The compiler bails out of a component it cannot prove safe and leaves
 * it as written, which is correct but silent. A build is not failed for
 * that unless the project asked (`panicThreshold`). */
const compileWith = (
	compiler: CompilerState,
	source: string,
	filePath: string
) => {
	const result = compiler.transform(source, {
		babelrc: false,
		compact: false,
		configFile: false,
		filename: filePath,
		parserOpts: {
			plugins: filePath.endsWith('.tsx') ? ['jsx', 'typescript'] : ['jsx']
		},
		plugins: [[compiler.plugin, compiler.options]],
		retainLines: true,
		sourceMaps: false
	});

	return result?.code ?? source;
};

/** `source` with React Compiler applied, or `source` itself when the
 *  compiler is off, the file is not one of the project's React files, or
 *  nothing in it is a component or hook. Throws when the compiler is on
 *  and not installed, or when the compiler reports an error the project's
 *  `panicThreshold` makes fatal. */
export const compileReactSource = (source: string, filePath: string) => {
	const options = optionsOf(configured);
	if (options === undefined) return source;
	if (!REACT_COMPILER_FILE.test(filePath)) return source;
	const key = createHash('sha1')
		.update(filePath)
		.update('\0')
		.update(source)
		.digest('hex');
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const compiled = compileWith(loadCompiler(options), source, filePath);
	if (cache.size >= CACHE_LIMIT) cache.clear();
	cache.set(key, compiled);

	return compiled;
};

/** A Bun plugin compiling the project's React files, for a browser build
 *  that has no other plugin loading them. A build that does (the React
 *  client pass, through `createRoutePagesPlugin`) calls
 *  `compileReactSource` from that plugin instead, since Bun gives a file
 *  to the first plugin whose `onLoad` answers. */
export const createReactCompilerPlugin = (): BunPlugin => ({
	name: 'absolute-react-compiler',
	setup(build) {
		build.onLoad({ filter: REACT_COMPILER_FILE }, async (args) => {
			if (!isReactCompilerEnabled()) return undefined;
			const source = await Bun.file(args.path).text();
			const compiled = compileReactSource(source, args.path);
			if (compiled === source) return undefined;

			return {
				contents: compiled,
				loader: args.path.endsWith('.jsx') ? 'jsx' : 'tsx'
			};
		});
	}
});
