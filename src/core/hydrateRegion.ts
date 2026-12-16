/* `<Hydrate never>`: part of a page that is rendered on the server and
 * never hydrated.
 *
 * Every framework's `Hydrate` renders its children inside one marker
 * element, `<absolute-region data-absolute-region="never"
 * style="display: contents">`,
 * and on the client renders the same element around something that never
 * resolves, so the framework leaves the server's markup alone.
 *
 * The client never renders the children, so new props cannot change
 * them. When a mounted page is given new data — a refresh, or a
 * navigation to the same page with other params — the request says it
 * has regions (`REGIONS_HEADER`), the server renders the page and sends
 * each region's markup beside the props (`extractRegionHtml`), and the
 * client puts it in place (`client/hydrateRegions.ts`). Regions are
 * matched by their order in the page; a region inside another is part
 * of the outer one's markup, so only outermost regions count, on both
 * sides. */

/** The marker element: a custom element, so it is plainly not part of
 *  the page's layout, and `display: contents` keeps it out of the box
 *  tree. */
export const REGION_ATTRIBUTE = 'data-absolute-region';
export const REGION_TAG = 'absolute-region';
export const REGIONS_HEADER = 'x-absolute-regions';

const REGION_OPEN = /<absolute-region\b[^>]*>/gi;
const REGION_TAG_RE = /<absolute-region\b[^>]*>|<\/absolute-region\s*>/gi;

/* Where the `</absolute-region>` closing the region whose start tag ends
 * at `from` is, or undefined when the markup ends first. */
const closingRegion = (html: string, from: number) => {
	REGION_TAG_RE.lastIndex = from;
	let depth = 1;
	for (
		let tag = REGION_TAG_RE.exec(html);
		tag;
		tag = REGION_TAG_RE.exec(html)
	) {
		depth += tag[0].startsWith('</') ? -1 : 1;
		if (depth === 0)
			return { contentEnd: tag.index, end: REGION_TAG_RE.lastIndex };
	}

	return undefined;
};

/** The request a page's regions are rendered for: the same page, asked
 *  for as a document. */
export const documentRequestFor = (request: Request) => {
	const headers = new Headers(request.headers);
	headers.set('accept', 'text/html');
	headers.delete(REGIONS_HEADER);
	/* The document is read here, as text: not compressed (a page that is
	 * not streamed is compressed before it is answered), and not a 304. */
	headers.delete('accept-encoding');
	headers.delete('if-none-match');
	headers.delete('if-modified-since');

	return new Request(request.url, { headers, method: 'GET' });
};
/** The inner markup of every outermost region in a rendered page, in
 *  document order. */
export const extractRegionHtml = (html: string) => {
	const regions: string[] = [];
	REGION_OPEN.lastIndex = 0;
	for (
		let open = REGION_OPEN.exec(html);
		open;
		open = REGION_OPEN.exec(html)
	) {
		const contentStart = REGION_OPEN.lastIndex;
		const closed = closingRegion(html, contentStart);
		if (!closed) break;
		regions.push(html.slice(contentStart, closed.contentEnd));
		REGION_OPEN.lastIndex = closed.end;
	}

	return regions;
};
export const regionsOfDocument = async (render: () => Promise<Response>) =>
	extractRegionHtml(await (await render()).text());
export const wantsRegions = (request: Request | undefined) =>
	request?.headers.get(REGIONS_HEADER) === '1';
