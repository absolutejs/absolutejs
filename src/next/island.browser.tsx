/* `@absolutejs/absolute/next/island`, in the browser: what a converted
 * `'use client'` component is where a server component renders it. See
 * ./islandProps.ts. */

import { type ComponentType, createElement } from 'react';
import { Island } from '../react/Island.browser';
import {
	isReactComponentLike,
	nextIslandComponentProps,
	splitNextIslandProps
} from './islandProps';

/** The component a server component renders: the island named
 *  `component` in the app's registry, given these props. Typed as the
 *  original, so its callers are checked as they were. */
export const nextIsland = <Props extends object>(component: string) => {
	const NextIsland = (input: Props) => {
		const { props, slots } = splitNextIslandProps(input);

		return createElement(Island, {
			component,
			framework: 'react',
			props,
			slots
		});
	};
	NextIsland.displayName = component;
	const typed: ComponentType<Props> = NextIsland;

	return typed;
};

/** The island's component in the registry: the original, rendered with
 *  its slots back in place. */
export const nextIslandComponent = (Original: unknown) => {
	if (!isReactComponentLike(Original))
		throw new Error(
			'nextIslandComponent: the island registry named something that is not a React component.'
		);
	const NextIslandComponent = (props: Record<string, unknown>) =>
		createElement(Original, nextIslandComponentProps(props));
	NextIslandComponent.displayName =
		Original.displayName || Original.name || 'NextIslandComponent';

	return NextIslandComponent;
};
