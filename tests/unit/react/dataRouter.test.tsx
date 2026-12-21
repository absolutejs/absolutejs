import { describe, expect, test } from 'bun:test';
import { renderToReadableStream } from 'react-dom/server';
import {
	data,
	redirect,
	type RouteObject,
	useLoaderData,
	useRouteError
} from 'react-router';
import { pageSignalOf } from '../../../src/core/pageSignal';
import { UniversalRouter } from '../../../src/react/router/UniversalRouter';

/* `<UniversalRouter routes>` on the server: the loaders run before the
 * shell is written, their data is in the HTML and in react-router's
 * hydration script, and what a loader decides is the page's answer. */

const Post = () => {
	const post = useLoaderData<{ title: string }>();

	return <h1 id="title">{post.title}</h1>;
};

const Failure = () => {
	const error = useRouteError();

	return (
		<p id="failure">
			{error instanceof Error ? error.message : 'not an error'}
		</p>
	);
};

const routes: RouteObject[] = [
	{
		element: <Post />,
		path: '/posts/:id',
		loader: async ({ params }) => {
			await Bun.sleep(20);

			return { title: `Post ${params.id}` };
		}
	},
	{
		path: '/private',
		loader: () => redirect('/login')
	},
	{
		element: <p>never</p>,
		errorElement: <Failure />,
		path: '/broken',
		loader: () => {
			throw new Error('loader broke');
		}
	},
	{
		element: <p>never</p>,
		errorElement: <p id="missing">missing</p>,
		path: '/gone',
		loader: () => {
			throw data(null, { status: 404 });
		}
	}
];

// Routes written in the render: a new array each time it runs.
const InlineRoutesPage = () => (
	<UniversalRouter
		routes={[
			{
				element: <Post />,
				path: '/',
				loader: ({ request }) => ({
					title: `Inline at ${new URL(request.url).pathname}`
				})
			}
		]}
		url="/"
	/>
);

const render = async (url: string) => {
	const stream = await renderToReadableStream(
		<html lang="en">
			<body>
				<UniversalRouter routes={routes} url={url} />
			</body>
		</html>,
		{ onError: () => undefined }
	);

	return new Response(stream).text();
};

const thrownBy = async (url: string) => {
	try {
		await render(url);
	} catch (error) {
		return error;
	}

	return undefined;
};

describe('UniversalRouter in data mode, on the server', () => {
	test('renders the matched route with what its loader returned', async () => {
		const html = await render('/posts/7');

		expect(html).toContain('<h1 id="title">Post 7</h1>');
		// react-router's script carries the data the browser hydrates with.
		expect(html).toContain('__staticRouterHydrationData');
		expect(html).toContain('Post 7');
	});

	test('a loader that redirects answers the page with the redirect', async () => {
		const signal = pageSignalOf(await thrownBy('/private'));

		expect(signal).toEqual({
			kind: 'redirect',
			location: '/login',
			status: 302
		});
	});

	test('an address no route matches is the app’s 404', async () => {
		const signal = pageSignalOf(await thrownBy('/nowhere'));

		expect(signal).toEqual({ kind: 'not-found' });
	});

	test('a loader that throws renders its route’s errorElement', async () => {
		expect(await render('/broken')).toContain(
			'<p id="failure">loader broke</p>'
		);
		expect(await render('/gone')).toContain('<p id="missing">missing</p>');
	});

	test('routes written inline, a new array each render, still render', async () => {
		const stream = await renderToReadableStream(<InlineRoutesPage />);

		expect(await new Response(stream).text()).toContain('Inline at /');
	});
});
