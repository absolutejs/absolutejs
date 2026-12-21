import type { BunPlugin } from 'bun';
import { relative } from 'node:path';
import { annotateJsxSources } from '../dev/jsxSourceLocations';
import { compileReactSource } from './reactCompiler';
import { transformReactRouteSource } from './reactRouteSource';
import { stripHydrateRegions } from './stripHydrateRegions';

/* The app's own React files (not a package's). */
const PROJECT_REACT_FILE = /^(?!.*[\\/]node_modules[\\/]).*\.[jt]sx$/;

/** Makes the pages in a React router load when first shown, in a Bun
 *  build (splitRoutePages.ts). Every build that bundles the app's React
 *  source uses it, browser and server alike, so both render the same
 *  boundaries. Files with no router pass through untouched. */
export const createRoutePagesPlugin = (
	options: {
		/** Browser builds: run React Compiler when `react.compiler` is on
		 *  (reactCompiler.ts). Here rather than in a plugin of its own,
		 *  because Bun gives a file to the first `onLoad` that answers. */
		compileReact?: boolean;
		/** Browser builds in a dev server that records where each element
		 *  was written (dev/jsxSourceLocations.ts), relative to this root. */
		sourceLocationsRoot?: string;
		/** Browser builds: drop the children of `<Hydrate never>`, which
		 *  the browser never renders (stripHydrateRegions.ts). */
		stripRegions?: boolean;
	} = {}
): BunPlugin => ({
	name: 'absolute-route-pages',
	setup(build) {
		build.onLoad({ filter: PROJECT_REACT_FILE }, async (args) => {
			const read = await Bun.file(args.path).text();
			const written =
				(options.stripRegions &&
					stripHydrateRegions(read, args.path)) ||
				read;
			const located =
				options.sourceLocationsRoot === undefined
					? written
					: annotateJsxSources(
							written,
							relative(
								options.sourceLocationsRoot,
								args.path
							).replace(/\\/g, '/')
						);
			const split =
				transformReactRouteSource(located, args.path) ?? located;
			const compiled = options.compileReact
				? compileReactSource(split, args.path)
				: split;
			if (compiled === read) return undefined;

			return {
				contents: compiled,
				loader: args.path.endsWith('.jsx') ? 'jsx' : 'tsx'
			};
		});
	}
});
