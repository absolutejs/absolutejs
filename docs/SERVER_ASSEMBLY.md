# Assembling the server: `prepare()` is required

An AbsoluteJS server is an Elysia app that mounts the `absolutejs` plugin
`prepare()` returns, then registers its own routes:

```ts
import { Elysia } from 'elysia';
import { asset, networking, prepare } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { Home } from './react/pages/Home';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () =>
		handleReactPageRequest({
			index: asset(manifest, 'HomeIndex'),
			Page: Home,
			props: {}
		})
	)
	.use(networking);
```

This is the only supported way to put the server together. Calling the page
handlers from an app that never mounts `absolutejs` is **not supported**. It
may appear to work, since a page handler returns a complete page, but
everything the framework does around the page is missing.

## What `absolutejs` mounts

`absolutejs` is not just a static file server. Under `absolute dev` and
`absolute start` it adds:

| What                                     | Without it                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The build's files, compressed copies and cache headers | Client bundles, stylesheets and images return 404                              |
| The request context                      | `headers()`, `cookies()` and `cacheTag()` throw, saying they were called outside a request |
| The form-action runtime                  | A form posted without JavaScript loses its result and its errors                               |
| `POST /__absolute/islands`               | Deferred islands never replace their fallback                                                  |
| `GET /__absolute/loading`                | The navigation layer's request for the `loading` indicator gets a 404, logged in the console  |
| Error and not-found pages                | `error.html` and `not-found` conventions are not served                                        |
| Health, rate limiting, request logging   | The config keys for them do nothing                                                            |
| `redirects`, `rewrites`, `headers`       | The routing rules in the config do nothing                                                     |
| Pre-rendered pages and revalidation      | `static.routes` pages are rendered on every request; `revalidatePath` has nothing to replace   |
| HMR, the dev toolbar and the error overlay (dev) | Edits do not reach the browser                                                         |

The list grows with the framework. Code that mounts `absolutejs` gets each
new piece without changing; code that copies pieces of it by hand does not.

## The navigation layer's 404

The navigation layer (`navigation: true` or `enableNavigation()`) asks for
`/__absolute/loading` once per session when a soft navigation takes longer
than 150 ms. An app built with `prepare()` answers it: the app's `loading`
indicators as JSON, or `204` when it has none. An app that skips
`absolutejs` answers 404. The layer reads that as "no indicator" and carries
on, but the browser logs the failed request.

That log is the symptom, not the problem. Mount `absolutejs` rather than
answering the path by hand: the same app is missing everything else in the
table above too.

## Tests that build their own server

The framework's own tests sometimes build a small Elysia server around a
page handler to test one thing. Such a server must answer every
framework path the test reaches. A test that soft-navigates must answer
`/__absolute/loading` (a `204` will do), or it sees the console error above.
Ten tests were fixed this way in beta.387. When a test needs more than one
or two of these paths, use `prepare()` instead.
