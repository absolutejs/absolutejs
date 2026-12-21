# React data router: loaders on the server, `<UniversalRouter routes>`

`UniversalRouter` from `@absolutejs/absolute/react/router` takes the
routes of a React single-page app in one of two ways.

- **As `<Routes>` children:** react-router's declarative mode, as before.
- **As a `routes` array:** react-router's data mode. Each route can have a
  `loader`, an `action` and an `errorElement`, and its component reads
  the loader's data with `useLoaderData()`.

```tsx
import { UniversalRouter } from '@absolutejs/absolute/react/router';
import { redirect, type RouteObject, useLoaderData } from 'react-router';

const Post = () => {
	const post = useLoaderData<{ title: string }>();

	return <h1>{post.title}</h1>;
};

// Outside the component, so every render hands the router the same array.
const routes: RouteObject[] = [
	{
		element: <Layout />,
		path: '/blog',
		children: [
			{ element: <PostList />, index: true, loader: listPosts },
			{
				element: <Post />,
				errorElement: <PostError />,
				path: ':id',
				loader: ({ params }) => fetchPost(params.id)
			},
			{ path: 'drafts', loader: () => redirect('/login') }
		]
	}
];

export const Blog = ({ url }: { url?: string }) => (
	<html lang="en">
		<body>
			<UniversalRouter routes={routes} url={url} />
		</body>
	</html>
);
```

Serve the page for every address under the router, as with any SPA page:

```ts
const blog = ({ request }: { request: Request }) =>
	handleReactPageRequest({
		index: asset(manifest, 'BlogIndex'),
		Page: Blog,
		props: { url: request.url },
		request
	});

app.get('/blog', blog).get('/blog/*', blog);
```

## What happens on the server

The matched routes' loaders run before the page is sent. The render
waits for them, so the HTML comes with their data, as Remix and
SvelteKit pages do. react-router's own script (`__staticRouterHydrationData`)
carries that data to the browser, and the browser hydrates with it
without running the loaders again.

A loader gets a `Request` for the address being rendered, with the
visitor's headers (cookies included) and their request's abort signal.
What it decides becomes the response:

| The loader | The response |
| --- | --- |
| returns data | 200, the page with the data |
| returns or throws `redirect('/x')` | that redirect (302 by default) |
| throws `data(…, { status: 404 })` | 404, the route's `errorElement` |
| throws an error | 500, the route's `errorElement` |
| (no route matches the address) | the app's 404 page |

An error with no `errorElement` on its route or above it shows
react-router's default error screen.

## What happens in the browser

Later navigations run the loaders **in the browser**, which is what
react-router's data mode does: a loader is code that runs on both sides,
so it should fetch from an API (the typed client from
`@absolutejs/absolute/client` works well) rather than read a database
directly. `action`s run in the browser when a react-router `<Form>`
submits.

`<Link>` from `@absolutejs/absolute/react/router` navigates inside the
router for an address one of its routes matches, as it does in
declarative mode. react-router's own `<Link>` and `useNavigate()` work
too.

**Scroll restoration** is on: Back and Forward return to where the page
was scrolled to, and a new navigation starts at the top. It is
react-router's `<ScrollRestoration>`, rendered for you; turn it off with
`scrollRestoration={false}`, for example to render your own with a
`getKey`.

## Notes

- Every app route sits under one route the framework adds (it publishes
  the router to `<Link>` and renders the scroll restoration). Automatic
  route ids therefore start with `0-`; give a route an explicit `id` if
  you read it with `useRouteLoaderData(id)`.
- The page's shell waits for the slowest loader. Streaming a loader's
  promise to the browser (react-router's `<Await>`) is not supported: the
  hydration data is plain JSON.
- Routes with `lazy`: the ones the first address matches are loaded
  before the router is created in the browser, so hydration should keep
  the server's markup. Not yet covered by a browser test.
- A POST to the page's address is not routed to a route's `action` on the
  server. Actions run in the browser.
- In dev, an edit to a route's component updates through Fast Refresh.
  Editing the routes array itself has not been tested with hot reload;
  reload the page if a change does not show.
- One data router per page.
