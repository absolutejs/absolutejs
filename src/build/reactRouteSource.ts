import { fileRouteLayoutScope } from './fileRoutes';
import { addLayoutIslandPersist } from './layoutIslandPersist';
import { splitRoutePages } from './splitRoutePages';

/** An app React file as every build and the dev server run it: a file-route
 *  layout's islands keyed to persist (build/layoutIslandPersist.ts), then a
 *  router's pages split to load when first shown (build/splitRoutePages.ts).
 *  `null` when neither changes anything. */
export const transformReactRouteSource = (source: string, fileName: string) => {
	const scope = fileRouteLayoutScope(fileName);
	const persisted =
		scope === undefined
			? null
			: addLayoutIslandPersist(source, scope, 'jsx');

	return splitRoutePages(persisted ?? source, fileName) ?? persisted;
};
