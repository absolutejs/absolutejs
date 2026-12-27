import {
	appendCurrentRouteHead,
	currentRouteHead
} from '../utils/fileRouteRef';
import { withBasePath } from '../utils/basePath';
import { isProductionRuntime } from '../utils/runtimeMode';

/* The stylesheet the build made from the CSS a React page imports (its
 * own, its layouts', its components'), linked from the head. A React page
 * writes its own `<head>`, and nothing put this one there: in production
 * the CSS was built, named `<Page>BundledCSS` in the manifest, and never
 * loaded. */

const INDEX_SUFFIX = 'Index';

type Manifest = Record<string, string>;

/* Which stylesheet belongs to which page entry. Read once per manifest:
 * a production manifest does not change. */
const stylesheets = new WeakMap<Manifest, Map<string, string>>();

const stylesheetsByEntry = (manifest: Manifest) => {
	const known = stylesheets.get(manifest);
	if (known) return known;
	const byEntry = new Map<string, string>();
	for (const [key, entry] of Object.entries(manifest)) {
		if (!key.endsWith(INDEX_SUFFIX)) continue;
		const href =
			manifest[`${key.slice(0, -INDEX_SUFFIX.length)}BundledCSS`];
		if (href) byEntry.set(entry, href);
	}
	stylesheets.set(manifest, byEntry);

	return byEntry;
};

/** The stylesheet built from what the page with this client entry
 *  imports. Production only: in dev the entry applies those styles
 *  itself, and keeps them current as they are edited. */
export const builtPageStylesheet = (index: string) => {
	const manifest = globalThis.__absoluteManifest;
	if (!manifest || index === '' || !isProductionRuntime()) return undefined;

	return stylesheetsByEntry(manifest).get(index);
};

/** Links a page's stylesheet from the head of the document this request
 *  is answered with, once, and not when the page links it itself. */
export const linkPageStylesheet = (href: string | undefined) => {
	if (!href) return;
	const linked = withBasePath(href);
	const html = `<link rel="stylesheet" href="${linked}">`;
	if (currentRouteHead()?.some((tag) => tag.html === html)) return;
	appendCurrentRouteHead([{ html, unlessPresent: linked }]);
};
