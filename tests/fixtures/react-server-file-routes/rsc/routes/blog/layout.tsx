import type { ReactNode } from 'react';

type BlogLayoutProps = {
	children?: ReactNode;
	params: Promise<{ slug?: string }>;
};

/* A nested layout, itself an async server component, given the route's
 * params beside its children as in Next. */
const BlogLayout = async ({ children, params }: BlogLayoutProps) => {
	const { slug } = await params;

	return (
		<section data-testid="blog-layout">
			<p data-testid="blog-layout-slug">
				layout sees {slug ?? 'nothing'}
			</p>
			{children}
		</section>
	);
};

export default BlogLayout;
