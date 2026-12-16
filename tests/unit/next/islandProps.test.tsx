import { describe, expect, test } from 'bun:test';
import { isValidElement } from 'react';
import {
	NEXT_SLOT_NAMES,
	nextIslandComponentProps,
	splitNextIslandProps
} from '../../../src/next/islandProps';

describe("a converted 'use client' component's props", () => {
	test('JSX props travel as slots, the rest as props', () => {
		const { props, slots } = splitNextIslandProps({
			children: <p>server</p>,
			count: 2,
			footer: ['a', 'b'].map((item) => <b key={item}>{item}</b>),
			label: 'x'
		});
		expect(props).toEqual({
			count: 2,
			label: 'x',
			[NEXT_SLOT_NAMES]: ['children', 'footer']
		});
		expect(Object.keys(slots)).toEqual(['children', 'footer']);
		expect(splitNextIslandProps({ label: 'x' }).props).toEqual({
			label: 'x'
		});
	});

	test('inside the island each slot is back under its name, as the slot element', () => {
		const props = nextIslandComponentProps({
			count: 2,
			[NEXT_SLOT_NAMES]: ['children']
		});
		expect(props.count).toBe(2);
		expect(NEXT_SLOT_NAMES in props).toBe(false);
		const slot = props.children;
		expect(isValidElement(slot)).toBe(true);
		expect(isValidElement(slot) ? slot.type : undefined).toBe(
			'absolute-slot'
		);
	});
});
