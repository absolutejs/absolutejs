import { Counter } from '../../components/Counter';

type PostProps = {
	params: Promise<{ slug: string }>;
	post: { title: string; views: number };
};

const Post = async ({ params, post }: PostProps) => {
	const { slug } = await params;

	return (
		<article>
			<h1 data-testid="post-title">{post.title}</h1>
			<p data-testid="post-slug">slug={slug}</p>
			<Counter initialCount={post.views} label="Views" />
		</article>
	);
};

export default Post;
