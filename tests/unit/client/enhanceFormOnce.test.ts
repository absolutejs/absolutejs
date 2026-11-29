import { afterAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

afterAll(() => GlobalRegistrator.unregister());

const { enhanceForm, enhanceForms } =
	await import('../../../src/client/formActions');

/* The islands bootstrap enhances a `client: 'none'` page's forms, a page
 * may call `enhanceForms()` itself, and a soft navigation runs a page's
 * entries again: a form enhanced twice must still submit once. */

const form = () => {
	const element = document.createElement('form');
	element.setAttribute('data-absolute-action', '');
	document.body.append(element);

	return element;
};

describe('enhancing a form', () => {
	test('twice is the same enhancement', () => {
		const element = form();
		const first = enhanceForm(element);

		expect(enhanceForm(element)).toBe(first);
	});

	test('after its cleanup, enhances afresh', () => {
		const element = form();
		const first = enhanceForm(element);
		first();

		expect(enhanceForm(element)).not.toBe(first);
	});

	test('enhanceForms over enhanced forms adds nothing', () => {
		const element = form();
		const added: string[] = [];
		const original = element.addEventListener.bind(element);
		element.addEventListener = ((type: string, ...rest: unknown[]) => {
			added.push(type);
			Reflect.apply(original, element, [type, ...rest]);
		}) as typeof element.addEventListener;
		enhanceForms(document);
		enhanceForms(document);

		expect(added.filter((type) => type === 'submit')).toHaveLength(1);
	});
});
