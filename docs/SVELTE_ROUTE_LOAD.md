# Svelte router: `<Route load>`

A route of the Svelte router (`@absolutejs/absolute/svelte/router`) can
load its own data. Give it a `load`, and its `content` snippet gets the
result as its second argument.

```svelte
<script lang="ts">
	import { redirect } from '@absolutejs/absolute/svelte/router';
	import Route from '@absolutejs/absolute/svelte/router/Route.svelte';
	import Router from '@absolutejs/absolute/svelte/router/Router.svelte';

	let { url }: { url?: string } = $props();

	const loadPost = async ({ params, request }) => {
		const response = await fetch(`https://api.example.com/posts/${params.id}`);
		if (response.status === 404)
			throw Object.assign(new Error('No such post'), { status: 404 });

		return response.json();
	};
</script>

<Router {url}>
	<Route path="/posts/:id" load={loadPost}>
		{#snippet content(params, post)}
			<h1>{post.title}</h1>
		{/snippet}
		{#snippet pending()}<p>Loading…</p>{/snippet}
		{#snippet error(reason, retry)}
			<p>{reason.message}</p>
			<button onclick={retry}>Try again</button>
		{/snippet}
	</Route>
	<Route path="/drafts" load={() => redirect('/login')}>
		{#snippet content()}{/snippet}
	</Route>
</Router>
```

A lazy route (`loader={() => import('./Post.svelte')}`) gets the data as
its component's `data` prop.

## When it runs

**On the server**, before the page renders. The router renders in
passes, because Svelte's server render cannot wait: the first pass finds
the matched route, the router's guards run, then the route's `load`
(with the guards' own lazy routes, in parallel), and the next pass
renders with the data. The HTML has it, and the page carries it to the
browser, which hydrates with it and does not load it again.

`load` is given `{ params, url, request }`. `request` is the visitor's
request on the server (cookies and headers) and `undefined` in the
browser.

**In the browser**, before a navigation onto the route commits: after
the guards allow it, the target route's `load` runs, and the page being
left stays on screen until it is done. Back and Forward load again.
A route whose data was not loaded by the navigation (a nested router the
navigation rendered, or a page rendered in the browser with
`ssr: false`) loads it itself, showing `pending` meanwhile.

A `load` runs on both sides, so it should fetch from an API rather than
read a database directly.

## What it decides

| `load` | On the server | In the browser |
| --- | --- | --- |
| returns data | the page with the data | the swap, with the data |
| throws or returns `redirect('/x')` | a 302 to `/x` | a navigation to `/x` instead |
| throws an error | the `error` snippet, status 500 or the error's `status` (400–599) | the `error` snippet |

A route with no `error` snippet fails the render on the server (the
app's error page) and reports the error in the browser. An error is not
sent to the browser with the page: the browser loads that route again.

## Notes

- The route's data is kept for the address it was loaded for; going back
  to an address loads it again.
- The data is sent as JSON, so it must be serialisable.
- `retry` in the `error` snippet runs the `load` again.

# `svelte: { async: true }`

```ts
export default defineConfig({
	svelte: { async: true },
	svelteDirectory: './svelte'
});
```

Compiles every Svelte component in Svelte's async mode, so `await` works
in markup, in `$derived` and at the top level of a component's script:

```svelte
<p>{await getAnswer()}</p>
```

The server render waits for it, and the browser hydrates with the same
value. Svelte marks the mode experimental, so it is off by default.
Components that use the framework's streamed `{#await}` or `<Hydrate>`
are compiled in it either way.
