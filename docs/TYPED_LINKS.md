# Typed links

A link to a page that does not exist, a missing param or a wrong search
param is a type error, in every framework, instead of a 404 in
production.

```tsx
<Link href="/admin/user">Users</Link>
//    ~~~~ Type '"/admin/user"' is not assignable to type …
//         Did you mean '"/admin/users"'?
```

## Where the routes come from

Elysia's app type already holds every route the app registers, with
`group()`, `prefix` and plugin paths applied: it is what Eden reads. The
route map is taken from it, plus the project's file routes.

`absolute dev`, `absolute build` and `absolute typecheck` find the app in
the server entry (the file your package scripts give `absolute dev`, else
`src/backend/server.ts`) and register it in the generated
`.absolutejs/types/routes.d.ts`. Nothing to write, as long as the entry
exports either:

```ts
// Eden's pattern (preferred: declaration emit accepts it)
const app = new Elysia().use(auth).get('/', …).listen(3000);
export type App = typeof app;

// or the app itself
export const server = new Elysia()…;
```

An app annotated with a type (`server: AnyElysia`) has no routes in its
type. `absolute typecheck` says so, and links are then checked against
file routes only. An app that lives somewhere else can be registered by
hand:

```ts
declare module '@absolutejs/absolute' {
	interface AbsoluteRegister {
		app: typeof server;
	}
}
```

Only GET routes are link targets: a link is a GET, so `route('/auth/signout')`
is an error when sign-out is a POST.

## `route()`

Builds the URL, with the path, its params and its search params checked:

```ts
route('/pricing');
route('/blog/:slug', { slug: post.slug });
route('/docs/*', { '*': 'guide/routing' }); // Elysia's wildcard
route('/search', { query: { q: 'shoes', page: 2 } }); // → /search?q=shoes&page=2
route('/blog/:slug', { slug }, { hash: 'comments' });
```

Options come after the params, or first for a path with none. `query` is
typed from the route's Elysia `query` schema when it has one
(`{ query: t.Object({ q: t.String() }) }` makes `q` required and a
string); a list repeats the key and `undefined` leaves it out.

## `Link` in every framework

Each framework's link takes a `RouteHref`: a path one of the routes serves
(each `:param` and `*` is any text, with any search and hash), another site
(`https:`, `http:`, `mailto:`, `tel:`, `sms:`), a same-page `#hash` or
`?query`, or an explicit `./` / `../` path. `route()` returns one.

| Framework | Link                                              | Checked by        |
| --------- | ------------------------------------------------- | ----------------- |
| React     | `<Link href>` from `@absolutejs/absolute/react/components` | `absolute typecheck` |
| Vue       | `<Link href>` from `@absolutejs/absolute/vue`     | vue-check         |
| Svelte    | `<Link to>` from `@absolutejs/absolute/svelte/router/Link.svelte` | svelte-check |
| Angular   | `<a [absLink]="target">`                          | angular-check (`strictTemplates`) |

Until an app is registered, `RouteHref` is any string: the route map would
hold file routes only, and a link to a route the app registers by hand
would be a false error.

A plain `<a href>`, and links in HTML and HTMX pages, are not a typed
position in any of these. `absolute links` checks those against the same
routes and exits non-zero on a dead one.
