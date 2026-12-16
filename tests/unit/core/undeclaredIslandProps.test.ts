import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { defineComponent } from 'vue';
import {
	declaredVueProps,
	isVuePassthrough,
	warnUndeclaredIslandProps
} from '../../../src/core/undeclaredIslandProps';

/* An island prop its component does not declare is reported in
 * development, once, and ignored in production. */

const originalEnv = process.env.NODE_ENV;

afterEach(() => {
	process.env.NODE_ENV = originalEnv;
});

describe('undeclared island props', () => {
	test('development names them once, with what happens to them', () => {
		process.env.NODE_ENV = 'development';
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
		const input: Parameters<typeof warnUndeclaredIslandProps>[0] = {
			component: 'Clock',
			declared: new Set(['zone']),
			framework: 'angular',
			props: { more: 1, zone: 'UTC' }
		};
		warnUndeclaredIslandProps(input);
		warnUndeclaredIslandProps(input);

		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			'The angular island "Clock" was given "more", which it does not declare as an input; it is ignored.'
		);
		warn.mockRestore();
	});

	test('production says nothing', () => {
		process.env.NODE_ENV = 'production';
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
		warnUndeclaredIslandProps({
			component: 'Rating',
			declared: new Set(['stars']),
			framework: 'vue',
			props: { other: 1 }
		});

		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	test('a Vue component declares its props, its mixins and its base', () => {
		const base = defineComponent({ props: { inherited: String } });
		const component = defineComponent({
			extends: base,
			mixins: [{ props: ['from-mixin'] }],
			props: { 'user-id': Number }
		});

		expect([...(declaredVueProps(component) ?? [])].sort()).toEqual([
			'fromMixin',
			'inherited',
			'userId'
		]);
		expect(isVuePassthrough('class')).toBe(true);
		expect(isVuePassthrough('onClick')).toBe(true);
		expect(isVuePassthrough('label')).toBe(false);
	});

	test('an async Vue component is not judged before it loads', () => {
		expect(declaredVueProps({ __asyncLoader: () => undefined })).toBe(
			undefined
		);
	});
});
