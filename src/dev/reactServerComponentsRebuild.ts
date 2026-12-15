import { relative, resolve } from 'node:path';
import type { BuildConfig } from '../../types/build';
import type { ConventionsMap } from '../../types/conventions';
import {
	buildReactServerComponentsPass,
	isReactServerStyleSource
} from '../build/buildReactServerComponents';
import { createStyleTransformConfig } from '../build/stylePreprocessor';
import { fileRouteRootOf } from '../build/fileRoutes';
import { reactServerRouteConventions } from '../build/reactServerRouteConventions';
import { getConventions, setConventions } from '../utils/resolveConvention';
import { normalizePath } from '../utils/normalizePath';
import { logError, logHmrUpdate, logWarn } from '../utils/logger';
import { populateAssetStore } from './assetStore';
import type { HMRState } from './clientManager';

const toError = (error: unknown) =>
	error instanceof Error ? error : new Error(String(error));

/* The RSC route folder's `error` and `not-found` point at bundles the
 * pass just rebuilt under new hashes, so their entry is replaced too. */
const refreshRouteConventions = async (
	routeRoot: string | undefined,
	outputs: Record<string, string>
) => {
	const { entry, problems } = await reactServerRouteConventions(
		routeRoot,
		outputs
	);
	for (const problem of problems) logWarn(`[file-routes] ${problem}`);
	const conventions: ConventionsMap = { ...getConventions() };
	if (entry) conventions['react-server'] = entry;
	else delete conventions['react-server'];
	setConventions(conventions);
};

const runPass = async (
	state: HMRState,
	config: BuildConfig,
	directory: string
) => {
	const { buildDir } = state.resolvedPaths;
	const routeRoot = fileRouteRootOf('react-server');
	const result = await buildReactServerComponentsPass({
		buildPath: buildDir,
		directory,
		incrementalFiles: undefined,
		isDev: true,
		projectRoot: process.cwd(),
		routeRoot,
		styleTransformConfig: createStyleTransformConfig(
			config.stylePreprocessors,
			config.postcss,
			{ autoprefixer: config.autoprefixer, browsers: config.browsers }
		)
	});
	if (!result) return;
	if (!result.success) {
		throw new Error(result.logs.map((log) => log.message).join('\n'));
	}
	Object.assign(state.manifest, result.manifest);
	await populateAssetStore(state.assetStore, result.manifest, buildDir);
	await refreshRouteConventions(routeRoot, result.conventionOutputs);
};

/* Dev rebuild for an edit under `reactServerComponentsDirectory`
 * (docs/REACT_SERVER_COMPONENTS_PLAN.md, Phase 1). The `.tsx` files there
 * would otherwise take the classic React fast path, which never rebuilds the
 * react-server bundles. Re-runs just the RSC pass and swaps the manifest
 * entries in place; the next request (a browser reload) renders the edit.
 * Pushing the update to open pages is Phase 3. Returns whether it handled
 * the file. */
export const rebuildReactServerComponents = async (
	state: HMRState,
	config: BuildConfig,
	filePath: string,
	currentHash: number
) => {
	const directory = config.reactServerComponentsDirectory;
	if (!directory) return false;
	const absolutePath = normalizePath(resolve(filePath));
	const inDirectory = absolutePath.startsWith(
		`${normalizePath(resolve(directory))}/`
	);
	// A stylesheet outside the directory that a page links (a shared
	// `styles/globals.css`) rebuilds the pass too, and is still left to
	// whatever else uses it.
	if (!inDirectory && !isReactServerStyleSource(absolutePath)) return false;

	if (inDirectory) state.fileHashes.set(absolutePath, currentHash);
	const startedAt = performance.now();
	try {
		await runPass(state, config, directory);
		logHmrUpdate(
			relative(process.cwd(), filePath),
			'react-server',
			Math.round(performance.now() - startedAt)
		);
	} catch (error) {
		logError('React Server Components build failed', toError(error));
	}

	return inDirectory;
};
