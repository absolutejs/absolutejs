import { SvelteComponent, type Snippet } from 'svelte';
import type { RouteHref } from '../../../types/routeMap';
import type { LinkPrefetchMode } from '../../../types/svelteRouter';

type LinkProps = {
	/** A route of the app (checked once an app is registered, see
	 *  `AbsoluteRegister`), another site, or a `#hash`. */
	to: RouteHref;
	replaceState?: boolean;
	prefetch?: LinkPrefetchMode;
	prerender?: boolean;
	keepFocus?: boolean;
	noScroll?: boolean;
	class?: string;
	target?: string;
	children?: Snippet;
	[key: string]: unknown;
};

declare const __propDef: { props: LinkProps };
type Props = typeof __propDef.props;

class Link extends SvelteComponent<Props> {}

export { Link as default };
