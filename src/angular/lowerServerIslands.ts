import type {
	IslandFramework,
	RuntimeIslandRenderProps
} from '../../types/island';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { deferredIslandPlaceholderHtml } from '../core/deferredIslands';
import {
	islandSlotChildren,
	lowerIslandElements,
	outermostIslandElements,
	withoutIslandSlotChildren
} from '../core/islandElements';
import { nextIslandSlotKey } from '../core/islandSlotSources';
import { renderIslandResult } from '../core/renderIslandMarkup';
import { isIslandHydrateMode } from '../core/islandHydrateMode';
import { readCspNonce } from '../utils/cspNonceRef';

const ATTRIBUTE_RE =
	/([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const islandFrameworks: IslandFramework[] = [
	'react',
	'svelte',
	'vue',
	'angular'
];

const decodeHtmlAttribute = (value: string) =>
	value
		.replaceAll('&quot;', '"')
		.replaceAll('&#34;', '"')
		.replaceAll('&apos;', "'")
		.replaceAll('&#39;', "'")
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isIslandFramework = (value: string): value is IslandFramework =>
	islandFrameworks.some((framework) => framework === value);

const isIslandHydrate = isIslandHydrateMode;

const parseAttributes = (attributeString: string) => {
	const attributes = new Map<string, string>();
	let match = ATTRIBUTE_RE.exec(attributeString);

	while (match) {
		const [, key, doubleQuotedValue, singleQuotedValue] = match;
		match = ATTRIBUTE_RE.exec(attributeString);
		if (!key) continue;

		attributes.set(
			key,
			decodeHtmlAttribute(doubleQuotedValue ?? singleQuotedValue ?? '')
		);
	}

	ATTRIBUTE_RE.lastIndex = 0;

	return attributes;
};

const parseAngularIslandProps = (
	attributeString: string
): RuntimeIslandRenderProps | null => {
	const attributes = parseAttributes(attributeString);
	const component = attributes.get('component');
	const framework = attributes.get('framework');
	const hydrate = attributes.get('hydrate') ?? 'load';
	/* The `persist` key the navigation layer matches a live island against.
	 * Read here as well as declared on the component: this lowering builds
	 * the island's markup from the tag's attributes, so a key it does not
	 * read never reaches the marker, and `persist` would silently do
	 * nothing on an Angular page. */
	const persist = attributes.get('persist');
	const serializedProps = attributes.get('data-abs-props') ?? '{}';

	if (!component || !framework) {
		return null;
	}

	if (!isIslandFramework(framework) || !isIslandHydrate(hydrate)) {
		return null;
	}

	let parsedProps: Record<string, unknown> = {};
	try {
		const candidate: unknown = JSON.parse(serializedProps);
		parsedProps = isRecord(candidate) ? candidate : {};
	} catch {
		// parsedProps remains default {}
	}

	return {
		component,
		framework,
		hydrate,
		...(persist === undefined ? {} : { persist }),
		props: parsedProps
	};
};

/* Children of the element: `<absolute-slot name>` content, rendered by
 * Angular (core/islandElements.ts). The server `Island` component projects
 * them with `<ng-content>`; a plain element under CUSTOM_ELEMENTS_SCHEMA
 * renders them as they are. */
const ANGULAR_ISLAND_TAGS = ['absolute-island'];

/* Set by the server `Island`'s host binding (Island.ts). */
const DEFERRED_HOST_ATTRIBUTE = /(?:^|\s)data-abs-defer(?=[\s=/]|$)/;

/* The server `Island` renders an empty `<div></div>` ahead of its
 * projected content (Island.ts). */
const PROJECTED_CONTENT_START = /^<div><\/div>/;

/* Each top-level `<absolute-island defer>` as a placeholder the browser
 * fills (core/deferredIslands.ts), its projected content the fallback.
 * Angular pages always take the fetch; only React pages stream the
 * island in the same response. Any island in the fallback is lowered
 * with the rest of the page afterwards. */
const lowerDeferredIslands = (html: string) => {
	const elements = outermostIslandElements(html, ANGULAR_ISLAND_TAGS).filter(
		(element) => DEFERRED_HOST_ATTRIBUTE.test(element.attributes)
	);
	if (elements.length === 0) return html;
	const nonce = readCspNonce();
	let result = '';
	let last = 0;
	elements.forEach((element) => {
		const island = parseAngularIslandProps(element.attributes);
		if (!island)
			throw new Error(
				`A deferred <absolute-island> needs framework and component attributes (${element.attributes.trim()}).`
			);
		/* Its `<absolute-slot>` children are slot content, waiting in the
		 * placeholder for the loader to move into the island; islands in
		 * it are lowered with the page's, after this. */
		const slots = islandSlotChildren(element.inner, ANGULAR_ISLAND_TAGS);
		const fallback = withoutIslandSlotChildren(
			element.inner,
			ANGULAR_ISLAND_TAGS
		).replace(PROJECTED_CONTENT_START, '');
		result +=
			html.slice(last, element.start) +
			deferredIslandPlaceholderHtml(
				island,
				fallback,
				nonce,
				Object.keys(slots).length > 0
					? { html: slots, key: nextIslandSlotKey() }
					: undefined
			);
		last = element.end;
	});

	return result + html.slice(last);
};

export const lowerAngularServerIslands = async (html: string) => {
	if (!html.includes('<absolute-island')) return html;
	const registry = requireCurrentIslandRegistry();

	return lowerIslandElements(lowerDeferredIslands(html), {
		islandTags: ANGULAR_ISLAND_TAGS,
		/* A deferred island inside another island's slot content is not
		 * supported yet, and is left as it is, as on HTML pages. */
		parse: (attributes) =>
			DEFERRED_HOST_ATTRIBUTE.test(attributes)
				? null
				: parseAngularIslandProps(attributes),
		render: (props) => renderIslandResult(registry, props)
	});
};
