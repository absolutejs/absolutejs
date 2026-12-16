import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`<Script>` now takes `onLoad` (once, when the script has loaded), `onReady` (then, and every time a component for the same script mounts later, without running the script again) and `onError`, and Svelte, Vue and Angular have the component too: `Script.svelte`, Vue's `<Script>` (`@load`, `@ready`, `@error`) and Angular's `<absolute-script>` (`ScriptComponent`, with `(loaded)`, `(ready)` and `(failed)`). On a page that hydrates, each runs its script in the browser once it has mounted; a page that does not hydrate is sent the tag. Given the `src` or `id` of a script already in the page, a component reports on that tag, including one whose fetch already failed.",
	kind: 'added',
	summary:
		'`<Script>` callbacks (`onLoad`, `onReady`, `onError`) and a `<Script>` component in Svelte, Vue and Angular',
	symbols: ['ScriptCallbacks', 'ScriptComponent', 'ScriptComponentProps']
};
