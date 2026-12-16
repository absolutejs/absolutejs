<script lang="ts">
	import { onMount } from 'svelte';
	import type { ScriptComponentProps } from '../../../types/script';
	import { mountScript } from '../../client/scriptLoader';
	import { readCspNonce } from '../../utils/cspNonceRef';
	import { pageHydrates } from '../../utils/scriptHydrationRef';
	import { scriptTag } from '../../utils/scriptAttributes';

	/* A third-party script, with a loading strategy, an identity and
	 * callbacks, as React's `<Script>`:
	 *
	 *   <Script src="https://widget.example/chat.js" strategy="lazyOnload" onReady={() => chat.open()} />
	 *
	 * On a page that hydrates it runs in the browser once the component has
	 * mounted, once per identity (`id`, or `src`) across soft navigations.
	 * On a page that does not hydrate it is sent live, with nothing to run
	 * the callbacks. Given the `src` or `id` of a script in the page's head
	 * metadata, it finds that tag and tells about it. */
	let { onError, onLoad, onReady, ...props }: ScriptComponentProps = $props();

	const live = typeof document === 'undefined' && !pageHydrates();

	onMount(() => {
		mountScript(props, { onError, onLoad, onReady }, readCspNonce());
	});
</script>

{#if live}
	{@html scriptTag(props, readCspNonce())}
{/if}
