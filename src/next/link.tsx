/* `next/link` for a Next.js library inside a converted app (the app's
 * own code imports `Link` from react/components; the converter rewrites
 * it). Next's props on the framework's prefetching link: `href` or `as`
 * as a string or `{ pathname, query, hash }`, `prefetch={false}` as no
 * prefetching, and Next-only props dropped. */

import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { Link } from '../react/components';
import { formatNextUrl, type Url } from './router';

export type NextLinkProps = Omit<
	AnchorHTMLAttributes<HTMLAnchorElement>,
	'href'
> & {
	as?: Url;
	children?: ReactNode;
	href: Url;
	legacyBehavior?: boolean;
	locale?: string | false;
	passHref?: boolean;
	prefetch?: boolean | null;
	replace?: boolean;
	scroll?: boolean;
	shallow?: boolean;
};

const NextLink = ({
	as: shownAs,
	href,
	legacyBehavior: _legacyBehavior,
	locale: _locale,
	passHref: _passHref,
	prefetch,
	scroll: _scroll,
	shallow: _shallow,
	...rest
}: NextLinkProps) => (
	<Link
		{...rest}
		href={formatNextUrl(shownAs ?? href)}
		prefetch={prefetch === false ? 'none' : 'viewport'}
	/>
);

export default NextLink;
