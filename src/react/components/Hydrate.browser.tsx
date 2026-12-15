import { createElement, lazy, memo, Suspense } from 'react';
import { REGION_ATTRIBUTE, REGION_TAG } from '../../core/hydrateRegion';
import type { HydrateProps } from './Hydrate';

/* Suspends forever. React hydrating a boundary whose content suspends
 * leaves the server's markup in place and moves on, which is exactly a
 * region that never hydrates; the children are never rendered here. */
const NeverResolves = lazy(() => new Promise<never>(() => undefined));

/* One element, built once. A dehydrated boundary that is handed new
 * props during an update is given up on — React client-renders it, and
 * the fallback (nothing) replaces the server's markup. The same element
 * every time, behind a memo that never sees a change, means no update
 * ever reaches it: the page around it re-renders freely. */
const REGION = createElement(
	REGION_TAG,
	{ [REGION_ATTRIBUTE]: 'never', style: { display: 'contents' } },
	<Suspense fallback={null}>
		<NeverResolves />
	</Suspense>
);

const neverChanges = () => true;

export const Hydrate = memo((_props: HydrateProps) => REGION, neverChanges);
