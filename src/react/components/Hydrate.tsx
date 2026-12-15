import { createElement, type ReactNode, Suspense } from 'react';
import { REGION_ATTRIBUTE, REGION_TAG } from '../../core/hydrateRegion';

export type HydrateProps = {
	children?: ReactNode;
	/** Render on the server only. The children's markup stays; their code
	 *  does not run in the browser and their state never exists there. */
	never: true;
};

/** Part of a page that is server-rendered and never hydrated: async
 *  components, server-only data, anything heavy that is only shown.
 *  Islands inside still hydrate. When the page gets new data (a refresh,
 *  or a navigation to the same page), its markup is rendered again on the
 *  server and replaced. */
export const Hydrate = ({ children }: HydrateProps) =>
	createElement(
		REGION_TAG,
		{ [REGION_ATTRIBUTE]: 'never', style: { display: 'contents' } },
		<Suspense fallback={null}>{children}</Suspense>
	);
