import { readFileSync, writeFileSync } from 'node:fs';
import type {
	IslandFramework,
	IslandRegistryInput,
	RuntimeIslandRenderProps
} from '../../types/island';
import {
	renderStreamingSlotPlaceholder,
	type StreamingSlot
} from '../utils/streamingSlots';
import {
	islandSlotChildren,
	lowerIslandElements,
	outermostIslandElements,
	withoutIslandSlotChildren
} from '../core/islandElements';
import { nextIslandSlotKey } from '../core/islandSlotSources';
import { dynamicIslandSlot, isDynamicIslandTag } from '../core/dynamicIslands';
import {
	DEFERRED_ISLAND_TAG_ATTRIBUTE,
	deferredIslandPlaceholderHtml
} from '../core/deferredIslands';
import { renderIslandResult } from '../core/renderIslandMarkup';
import { loadIslandRegistryBuildInfo } from './islandEntries';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { extractStaticStreamingTags } from '../core/staticStreaming';
import { isIslandHydrateMode } from '../core/islandHydrateMode';

const ISLAND_TAG_RE_SOURCE =
	'<(?:absolute-island|island)\\b([^>]*?)(?:\\/\\>|>(?:[\\s\\S]*?)<\\/(?:absolute-island|island)>)';
const ATTRIBUTE_RE_SOURCE =
	'([A-Za-z_:][-A-Za-z0-9_:.]*)\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')';

const islandFrameworks: IslandFramework[] = [
	'react',
	'svelte',
	'vue',
	'angular'
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isIslandFramework = (value: string): value is IslandFramework =>
	islandFrameworks.some((framework) => framework === value);

const isIslandHydrationMode = isIslandHydrateMode;

type HTMLAttributeMap = Map<string, string>;

const parseHtmlAttributes = (attributeString: string) => {
	const attributeRe = new RegExp(ATTRIBUTE_RE_SOURCE, 'g');
	const attributes = new Map<string, string>();
	let match = attributeRe.exec(attributeString);

	while (match) {
		const [, key, doubleQuotedValue, singleQuotedValue] = match;
		match = attributeRe.exec(attributeString);
		if (!key) continue;

		const value = doubleQuotedValue ?? singleQuotedValue ?? '';
		attributes.set(key, value);
	}

	return attributes;
};

const parseIslandAttributes = (
	attributeString: string
): RuntimeIslandRenderProps | null => {
	const attributes = parseHtmlAttributes(attributeString);
	const framework = attributes.get('framework');
	const component = attributes.get('component');
	const hydrate = attributes.get('hydrate') ?? 'load';
	const propsSource = attributes.get('props') ?? '{}';
	/* The island's key across a swap: a soft navigation, or an HTMX swap
	 * whose new markup has an island with the same key, keeps the live
	 * island and gives it the new props (client/islandPropsUpdates.ts). */
	const persist = attributes.get('persist');

	if (!framework || !component) {
		return null;
	}

	if (!isIslandFramework(framework)) {
		throw new Error(`Unsupported static island framework "${framework}".`);
	}

	if (!isIslandHydrationMode(hydrate)) {
		throw new Error(`Unsupported static island hydrate mode "${hydrate}".`);
	}

	let parsedProps: Record<string, unknown>;
	try {
		const candidate: unknown = JSON.parse(propsSource);
		parsedProps = isRecord(candidate) ? candidate : {};
	} catch (error) {
		throw new Error(
			`Failed to parse static island props JSON for ${framework}:${component}: ${
				error instanceof Error ? error.message : String(error)
			}`,
			{ cause: error }
		);
	}

	return {
		component,
		framework,
		hydrate,
		...(persist ? { persist } : {}),
		props: parsedProps
	};
};

/* `<absolute-island>` (or `<island>`) elements, with `<absolute-slot
 * name>` children for the island's slots (core/islandElements.ts). */
const STATIC_ISLAND_TAGS = ['absolute-island', 'island'];

/* A dynamic island is a hole, not baked into the page: it is left as
 * written here and becomes a slot per request (extractDynamicIslands). A
 * deferred one is left for `lowerDeferredIslands`. */
const parseIslandTag = (attributeString: string) =>
	isDynamicIslandTag(attributeString) ||
	DEFERRED_ISLAND_TAG_ATTRIBUTE.test(attributeString)
		? null
		: parseIslandAttributes(attributeString);

const lowerStaticIslands = (html: string, registry: IslandRegistryInput) =>
	lowerIslandElements(html, {
		islandTags: STATIC_ISLAND_TAGS,
		parse: parseIslandTag,
		render: (props) => renderIslandResult(registry, props)
	});

/* Each `<absolute-island defer>` as a placeholder the browser fills
 * (core/deferredIslands.ts): its `<absolute-slot>` children are its slot
 * content, waiting in the placeholder for the island, and the rest is the
 * fallback, with any island in either lowered like the page's. */
const lowerDeferredIslands = async (
	html: string,
	registry: IslandRegistryInput
) => {
	if (!/<(?:absolute-island|island)\b[^>]*\bdefer\b/i.test(html)) return html;
	const elements = outermostIslandElements(html, STATIC_ISLAND_TAGS).filter(
		(element) => DEFERRED_ISLAND_TAG_ATTRIBUTE.test(element.attributes)
	);
	const placeholders = await Promise.all(
		elements.map(async (element) => {
			const island = parseIslandAttributes(element.attributes);
			if (!island || isDynamicIslandTag(element.attributes))
				throw new Error(
					`A deferred <absolute-island> needs framework and component attributes, and cannot also be dynamic (${element.attributes.trim()}).`
				);
			const declared = islandSlotChildren(
				element.inner,
				STATIC_ISLAND_TAGS
			);
			const [fallback, slots] = await Promise.all([
				lowerStaticIslands(
					withoutIslandSlotChildren(
						element.inner,
						STATIC_ISLAND_TAGS
					),
					registry
				),
				Promise.all(
					Object.entries(declared).map(
						async ([name, content]) =>
							[
								name,
								await lowerStaticIslands(content, registry)
							] as const
					)
				)
			]);

			return deferredIslandPlaceholderHtml(
				island,
				fallback,
				undefined,
				slots.length > 0
					? {
							html: Object.fromEntries(slots),
							key: nextIslandSlotKey()
						}
					: undefined
			);
		})
	);
	let result = '';
	let last = 0;
	elements.forEach((element, index) => {
		result += html.slice(last, element.start) + (placeholders[index] ?? '');
		last = element.end;
	});

	return result + html.slice(last);
};

const ID_ATTRIBUTE = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** `html` with each top-level dynamic island replaced by its hole's
 *  placeholder (its content, the fallback), and the slots that fill them
 *  (core/dynamicIslands.ts). */
export const extractDynamicIslands = (html: string) => {
	const slots: StreamingSlot[] = [];
	if (!/<(?:absolute-island|island)\b[^>]*\bdynamic\b/i.test(html))
		return { html, slots };
	const elements = outermostIslandElements(html, STATIC_ISLAND_TAGS).filter(
		(element) => isDynamicIslandTag(element.attributes)
	);
	let result = '';
	let last = 0;
	elements.forEach((element) => {
		const parsed = parseIslandAttributes(element.attributes);
		const idMatch = ID_ATTRIBUTE.exec(element.attributes);
		const id = idMatch?.[1] ?? idMatch?.[2];
		if (!parsed || !id)
			throw new Error(
				`A dynamic <absolute-island> needs framework, component and id attributes: the id names the hole its route fills (${element.attributes.trim()}).`
			);
		if (/<absolute-slot\b/i.test(element.inner))
			throw new Error(
				`Dynamic island "${id}" has <absolute-slot> content. A dynamic island's content is its fallback; give the island its content through props.`
			);
		const { props, ...island } = parsed;
		slots.push(
			dynamicIslandSlot(
				id,
				{
					component: island.component,
					framework: island.framework,
					hydrate:
						typeof island.hydrate === 'string'
							? island.hydrate
							: undefined,
					persist:
						typeof island.persist === 'string'
							? island.persist
							: undefined
				},
				props ?? {},
				element.inner
			)
		);
		result +=
			html.slice(last, element.start) +
			renderStreamingSlotPlaceholder(id, element.inner);
		last = element.end;
	});

	return { html: result + html.slice(last), slots };
};

export const transformStaticPageHtml = async (
	originalHtml: string,
	registry: IslandRegistryInput
) => {
	if (!/<(?:absolute-island|island)\b/i.test(originalHtml))
		return originalHtml;

	return lowerDeferredIslands(
		await lowerStaticIslands(originalHtml, registry),
		registry
	);
};

const HTMX_STREAM_SLOT_TAG_RE =
	/<abs-htmx-stream-slot\b([^>]*?)(?:\/>|>([\s\S]*?)<\/abs-htmx-stream-slot>)/gi;

const requireAttribute = (attributes: HTMLAttributeMap, name: string) => {
	const value = attributes.get(name)?.trim();
	if (!value) {
		throw new Error(
			`Static <abs-htmx-stream-slot> requires a "${name}" attribute.`
		);
	}

	return value;
};

const injectAttributesIntoSingleRootElement = (
	fallbackHtml: string,
	attributes: HTMLAttributeMap
) => {
	const trimmed = fallbackHtml.trim();
	if (!trimmed) {
		throw new Error(
			'Static <abs-htmx-stream-slot> requires fallback HTML inside the element body.'
		);
	}

	const openingTagMatch = trimmed.match(/^<([A-Za-z][\w:-]*)([^>]*)>/);
	if (!openingTagMatch) {
		throw new Error(
			'Static <abs-htmx-stream-slot> fallback must start with a single root HTML element.'
		);
	}

	const attributeSource = [...attributes.entries()]
		.map(([key, value]) => `${key}="${value}"`)
		.join(' ');
	if (!attributeSource) {
		return trimmed;
	}

	const [openingTag, tagName, rawExistingAttributes = ''] = openingTagMatch;
	const existingAttributes = rawExistingAttributes.trim();
	const mergedAttributes = existingAttributes
		? `${existingAttributes} ${attributeSource}`
		: attributeSource;

	return trimmed.replace(openingTag, `<${tagName} ${mergedAttributes}>`);
};

export const transformStaticHTMXStreamSlotHtml = (originalHtml: string) => {
	let nextIndex = 0;
	let result = '';
	let match = HTMX_STREAM_SLOT_TAG_RE.exec(originalHtml);

	while (match) {
		const [fullMatch, rawAttributeString = '', innerHtml = ''] = match;
		const attributes = parseHtmlAttributes(rawAttributeString);
		const loweredAttributes = new Map<string, string>([
			['hx-get', requireAttribute(attributes, 'src')],
			['hx-trigger', attributes.get('trigger') ?? 'load'],
			['hx-swap', attributes.get('swap') ?? 'outerHTML'],
			['hx-target', attributes.get('target') ?? 'this']
		]);

		result += originalHtml.slice(nextIndex, match.index);
		result += injectAttributesIntoSingleRootElement(
			innerHtml,
			loweredAttributes
		);
		nextIndex = match.index + fullMatch.length;
		match = HTMX_STREAM_SLOT_TAG_RE.exec(originalHtml);
	}

	return result + originalHtml.slice(nextIndex);
};

export const transformStaticStreamingSlotHtml = (originalHtml: string) => {
	const slotDefinitions = extractStaticStreamingTags(originalHtml);
	if (slotDefinitions.length === 0) {
		return originalHtml;
	}

	const tagRe =
		/<abs-stream-slot\b([^>]*?)(?:\/>|>([\s\S]*?)<\/abs-stream-slot>)/gi;
	let nextIndex = 0;
	let slotIndex = 0;
	let result = '';
	let match = tagRe.exec(originalHtml);

	while (match) {
		const [fullMatch] = match;
		const tag = slotDefinitions[slotIndex++];
		if (!tag) {
			throw new Error(
				'Static streaming slot transform lost sync with parsed slot definitions.'
			);
		}
		result += originalHtml.slice(nextIndex, match.index);
		result += renderStreamingSlotPlaceholder(tag.id, tag.fallbackHtml);
		nextIndex = match.index + fullMatch.length;
		match = tagRe.exec(originalHtml);
	}

	return result + originalHtml.slice(nextIndex);
};

const transformStaticPage = async (
	pagePath: string,
	registry: IslandRegistryInput
) => {
	const originalHtml = readFileSync(pagePath, 'utf-8');
	const transformedHtml = await transformStaticPageHtml(
		originalHtml,
		registry
	);

	if (transformedHtml !== originalHtml) {
		writeFileSync(pagePath, transformedHtml);
	}
};

export const transformCurrentStaticPageHtml = async (
	html: string,
	options: {
		enableHTMXStreaming?: boolean;
		enableStaticStreaming?: boolean;
	} = {}
) => {
	const transformedHTMXStreamingHtml =
		options.enableHTMXStreaming === false
			? html
			: transformStaticHTMXStreamSlotHtml(html);
	const transformedStreamingHtml =
		options.enableStaticStreaming === false
			? transformedHTMXStreamingHtml
			: transformStaticStreamingSlotHtml(transformedHTMXStreamingHtml);
	const islandTagRe = new RegExp(ISLAND_TAG_RE_SOURCE, 'i');
	if (!islandTagRe.test(transformedStreamingHtml)) {
		return transformedStreamingHtml;
	}

	return transformStaticPageHtml(
		transformedStreamingHtml,
		requireCurrentIslandRegistry()
	);
};
export const transformStaticPagesWithIslands = async (
	registryPath: string | undefined,
	pagePaths: string[]
) => {
	if (!registryPath || pagePaths.length === 0) {
		return;
	}

	const { registry } = await loadIslandRegistryBuildInfo(registryPath);

	await Promise.all(
		pagePaths.map((pagePath) => transformStaticPage(pagePath, registry))
	);
};
