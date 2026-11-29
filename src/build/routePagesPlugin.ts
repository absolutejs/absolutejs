import type { BunPlugin } from 'bun';
import { relative } from 'node:path';
import { annotateJsxSources } from '../dev/jsxSourceLocations';
import { splitRoutePages } from './splitRoutePages';

/* The app's own React files (not a package's). */
const PROJECT_REACT_FILE = /^(?!.*[\\/]node_modules[\\/]).*\.[jt]sx$/;

/** Makes the pages in a React router load when first shown, in a Bun
 *  build (splitRoutePages.ts). Every build that bundles the app's React
 *  source uses it, browser and server alike, so both render the same
 *  boundaries. Files with no router pass through untouched. */
export const createRoutePagesPlugin = (
	options: {
		/** Browser builds in a dev server that records where each element
		 *  was written (dev/jsxSourceLocations.ts), relative to this root. */
		sourceLocationsRoot?: string;
	} = {}
): BunPlugin => ({
	name: 'absolute-route-pages',
	setup(build) {
		build.onLoad({ filter: PROJECT_REACT_FILE }, async (args) => {
			const written = await Bun.file(args.path).text();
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
			const split = splitRoutePages(located, args.path);
			if (split === null && located === written) return undefined;

			return {
				contents: split ?? located,
				loader: args.path.endsWith('.jsx') ? 'jsx' : 'tsx'
			};
		});
	}
});
