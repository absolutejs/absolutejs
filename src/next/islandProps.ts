/* The two halves of a converted `'use client'` component
 * (docs/NEXTJS_MIGRATION_PLAN.md, "The fallback"): where a server
 * component renders it, an island; inside the island, the original.
 *
 * Next lets a server component hand a client component JSX — `children`,
 * or any prop — rendered on the server. An island's props are JSON, so
 * that JSX travels as island slots instead: each element-valued prop
 * becomes a slot of the same name, its name is noted in the props, and
 * inside the island the original component is given an
 * `<absolute-slot name="…">` in its place, which the server fills with
 * the rendered content and the browser keeps (core/islandSlots.ts). */

import {
	type ComponentType,
	createElement,
	isValidElement,
	type ReactNode
} from 'react';
import { reviveNextAction } from './action';

/** The prop naming the props that arrived as slots. */
export const NEXT_SLOT_NAMES = '__nextSlots';

const isElementContent = (value: unknown): value is ReactNode =>
	isValidElement(value) ||
	(Array.isArray(value) && value.some((item) => isValidElement(item)));

type SplitProps = {
	props: Record<string, unknown>;
	slots: Record<string, ReactNode>;
};

/** A client component's props, as the island takes them: the JSX ones as
 *  slots, the rest as props. */
export const splitNextIslandProps = (input: object) => {
	const entries = Object.entries(input);
	const slotEntries = entries.filter(([, value]) => isElementContent(value));
	const split: SplitProps = {
		props: Object.fromEntries([
			...entries.filter(([, value]) => !isElementContent(value)),
			...(slotEntries.length > 0
				? [[NEXT_SLOT_NAMES, slotEntries.map(([name]) => name)]]
				: [])
		]),
		slots: Object.fromEntries(
			slotEntries.flatMap(([name, value]) =>
				isElementContent(value) ? [[name, value]] : []
			)
		)
	};

	return split;
};

const slotNamesOf = (props: Record<string, unknown>) => {
	const names = props[NEXT_SLOT_NAMES];

	return Array.isArray(names)
		? names.filter((name): name is string => typeof name === 'string')
		: [];
};

/** A React component: a function, or what `memo`/`forwardRef` return. */
export const isReactComponentLike = (
	value: unknown
): value is ComponentType<Record<string, unknown>> =>
	typeof value === 'function' ||
	(typeof value === 'object' && value !== null && '$$typeof' in value);

/** The props the original component renders with inside the island: each
 *  slot back under its own name, as the element the content goes into. */
export const nextIslandComponentProps = (props: Record<string, unknown>) => {
	const names = slotNamesOf(props);
	// A server action passed as a prop arrives as `{ __nextAction }`.
	const rest = Object.fromEntries(
		Object.entries(props)
			.filter(([name]) => name !== NEXT_SLOT_NAMES)
			.map(([name, value]) => [name, reviveNextAction(value)])
	);

	return {
		...rest,
		...Object.fromEntries(
			names.map((name) => [
				name,
				createElement('absolute-slot', { key: name, name })
			])
		)
	};
};
