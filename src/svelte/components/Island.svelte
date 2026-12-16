<script context="module" lang="ts">
	let islandSlotIndex = 0;

	const createSlotId = () => {
		const current = islandSlotIndex;
		islandSlotIndex += 1;

		return `absolute-svelte-island-${current.toString(36)}`;
	};
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	/* By the package's own name, as Image.svelte does: this file ships as
	   source, and a checker that reads it (svelte-check under TypeScript 7)
	   must reach the same declarations the app's island registry is
	   merged into. A relative path reached a copy that is not published. */
	import type {
		IslandRenderProps,
		RuntimeIslandRenderProps
	} from '@absolutejs/absolute/islands';
	// Relative, and copied into dist/ by the build: this component ships
	// as source and compiles in the user's project, so it cannot import
	// core/islandMarkupAttributes.ts — and writing the media split twice is
	// how a Svelte island would quietly hydrate where a React one waits.
	import {
		hydrateMediaOf,
		hydrateModeOf
	} from '../../core/islandHydrateMode';

	let {
		component,
		framework,
		hydrate = 'load',
		persist,
		props
	}: IslandRenderProps = $props();

	const slotId = createSlotId();

	const escapeHtmlAttribute = (value: string) =>
		value
			.replaceAll('&', '&amp;')
			.replaceAll('"', '&quot;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;');

	const buildFallbackMarkup = (runtimeProps: RuntimeIslandRenderProps) => {
		const attributes: [string, string][] = [
			...(runtimeProps.persist === undefined ||
			runtimeProps.persist === false ||
			runtimeProps.persist === ''
				? []
				: ([['data-absolute-persist', runtimeProps.persist]] as [
						string,
						string
					][])),
			['data-component', runtimeProps.component],
			['data-framework', runtimeProps.framework],
			['data-hydrate', hydrateModeOf(runtimeProps.hydrate)],
			...(hydrateMediaOf(runtimeProps.hydrate) === undefined
				? []
				: ([
						[
							'data-hydrate-media',
							hydrateMediaOf(runtimeProps.hydrate) ?? ''
						]
					] as [string, string][])),
			['data-island', 'true'],
			['data-props', JSON.stringify(runtimeProps.props ?? {})]
		];

		const serialized = attributes
			.map(([name, value]) => `${name}="${escapeHtmlAttribute(value)}"`)
			.join(' ');

		return `<div ${serialized}></div>`;
	};

	/* The island's markup, read once. The island's framework owns what is
	 * inside the marker from here on: writing it again would replace the
	 * live island with a copy of itself. New props change the marker's
	 * `data-props` alone (below), and the islands runtime hands them to
	 * the island, which keeps its state (client/islandPropsUpdates.ts). */
	const html = untrack(() => {
		const runtimeProps = {
			component,
			framework,
			hydrate,
			persist,
			props
		};

		if (typeof document === 'undefined') {
			return buildFallbackMarkup(runtimeProps);
		}

		const slot = document.querySelector<HTMLElement>(
			`[data-absolute-island-slot="${slotId}"]`
		);

		return slot?.innerHTML ?? buildFallbackMarkup(runtimeProps);
	});

	let wrapper: HTMLElement | undefined = $state();

	$effect(() => {
		const current = JSON.stringify(props ?? {});
		const marker = wrapper?.querySelector(':scope > [data-island="true"]');
		if (marker && marker.getAttribute('data-props') !== current)
			marker.setAttribute('data-props', current);
	});
</script>

<div
	bind:this={wrapper}
	data-absolute-island-slot={slotId}
	style="display: contents"
>
	{@html html}
</div>
