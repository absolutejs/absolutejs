<script lang="ts">
	/* `<Hydrate never>`: part of a page that is server-rendered and never
	 * hydrated. AbsoluteJS rewrites the tag when it compiles a page
	 * (svelte/lowerHydrateSyntax.ts): the server gets the children, the
	 * browser gets an empty region whose server markup is kept. This
	 * component is what the tag resolves to where it is not rewritten,
	 * and what gives it its types; it renders the children everywhere. */
	import type { Snippet } from 'svelte';

	let { children }: { children?: Snippet; never: true } = $props();
</script>

<absolute-region data-absolute-region="never" style="display: contents">
	{@render children?.()}
</absolute-region>
