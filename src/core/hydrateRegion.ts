/* `<Hydrate never>`: part of a page that is rendered on the server and
 * never hydrated.
 *
 * Every framework's `Hydrate` renders its children inside one marker
 * element, `<div data-absolute-region="never" style="display: contents">`,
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

export const REGION_ATTRIBUTE = 'data-absolute-region';

/** Sent with a route-data request by a page that has regions on screen. */
export const REGIONS_HEADER = 'x-absolute-regions';

const REGION_OPEN = /<div\b[^>]*\sdata-absolute-region(?:=|\s|>|\/)[^>]*>/gi;
const DIV_TAG = /<div\b[^>]*>|<\/div\s*>/gi;

/* The index just past the `</div>` that closes the `<div>` whose start
 * tag ends at `from`, or undefined when the markup ends first. */
const closingDivEnd = (html: string, from: number) => {
	DIV_TAG.lastIndex = from;
	let depth = 1;
	for (let tag = DIV_TAG.exec(html); tag; tag = DIV_TAG.exec(html)) {
		depth += tag[0].startsWith('</') ? -1 : 1;
		if (depth === 0)
			return { contentEnd: tag.index, end: DIV_TAG.lastIndex };
	}

	return undefined;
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
		const closed = closingDivEnd(html, contentStart);
		if (!closed) break;
		regions.push(html.slice(contentStart, closed.contentEnd));
		REGION_OPEN.lastIndex = closed.end;
	}

	return regions;
};

/** Whether a route-data request came from a page with regions on screen. */
export const wantsRegions = (request: Request | undefined) =>
	request?.headers.get(REGIONS_HEADER) === '1';

/** `request` as an ordinary document request: what a handler renders
 *  its page for when the page's regions are wanted. */
export const documentRequestFor = (request: Request) => {
	const headers = new Headers(request.headers);
	headers.set('accept', 'text/html');
	headers.delete(REGIONS_HEADER);

	return new Request(request.url, { headers, method: 'GET' });
};

/** The regions of the page `render` answers with. For a renderer that
 *  writes its markup in order (Vue, Svelte): the finished document holds
 *  every region complete. */
export const regionsOfDocument = async (render: () => Promise<Response>) =>
	extractRegionHtml(await (await render()).text());
