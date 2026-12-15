import { NotFound } from 'elysia';
import type { FileRouteContext } from '@absolutejs/absolute';

type Post = { title: string; views: number };

const POSTS: Record<string, Post> = {
	hello: { title: 'Hello, server components', views: 10 },
	world: { title: 'World of layouts', views: 20 }
};

export const beforeHandle = ({
	params,
	redirect
}: FileRouteContext<'/blog/:slug'>) =>
	params.slug === 'secret' ? redirect('/') : undefined;

export const entries = () => Object.keys(POSTS).map((slug) => ({ slug }));

export const load = ({ params }: FileRouteContext<'/blog/:slug'>) => {
	const post = POSTS[params.slug];
	if (!post) throw new NotFound();

	return { post };
};
