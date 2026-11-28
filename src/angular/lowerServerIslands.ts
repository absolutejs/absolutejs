import type {
	IslandFramework,
	IslandHydrateMode,
	RuntimeIslandRenderProps
} from '../../types/island';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { lowerIslandElements } from '../core/islandElements';
import { renderIslandResult } from '../core/renderIslandMarkup';

const ATTRIBUTE_RE =
	/([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const islandFrameworks: IslandFramework[] = [
	'react',
	'svelte',
	'vue',
	'angular'
];

const islandHydrationModes: IslandHydrateMode[] = [
	'load',
	'idle',
	'visible',
	'none'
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

const isIslandHydrate = (value: string): value is IslandHydrateMode =>
	islandHydrationModes.some((mode) => mode === value);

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

export const lowerAngularServerIslands = async (html: string) => {
	if (!html.includes('<absolute-island')) return html;
	const registry = requireCurrentIslandRegistry();

	return lowerIslandElements(html, {
		islandTags: ANGULAR_ISLAND_TAGS,
		parse: parseAngularIslandProps,
		render: (props) => renderIslandResult(registry, props)
	});
};
