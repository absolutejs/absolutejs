import { describe, expect, test } from 'bun:test';
import {
	holdFormState,
	REACT_SERVER_FORM_STATE_HEADER,
	type ReactFormState,
	releaseFormState,
	takeFormState
} from '../../../src/react/serverComponents/formStateRef';

/* How a form state gets from the action a form posted without JavaScript
 * to the render of the page that answers it. */

const STATE: ReactFormState = [{ message: 'ok' }, 'k1', 'abc', 0];

const sentWith = (key: string) =>
	new Request('http://acme.test/forms', {
		headers: { [REACT_SERVER_FORM_STATE_HEADER]: key }
	});

describe('a held form state', () => {
	test('reaches the render whose request carries its key, once', () => {
		const key = holdFormState(STATE);

		expect(takeFormState(sentWith(key))).toEqual(STATE);
		expect(takeFormState(sentWith(key))).toBeUndefined();
	});

	test('is gone once released, read or not', () => {
		const key = holdFormState(STATE);
		releaseFormState(key);

		expect(takeFormState(sentWith(key))).toBeUndefined();
	});

	test('cannot be reached with a key it was not held under', () => {
		holdFormState(STATE);

		expect(takeFormState(sentWith('guessed'))).toBeUndefined();
		expect(
			takeFormState(new Request('http://acme.test/forms'))
		).toBeUndefined();
		expect(takeFormState(undefined)).toBeUndefined();
	});

	/* The endpoint and the page handler can be in different bundles of the
	 * package, each with its own copy of the module. */
	test('is shared by every copy of the module', async () => {
		const copy: typeof import('../../../src/react/serverComponents/formStateRef') =
			await import(
				`../../../src/react/serverComponents/formStateRef.ts?copy=${Date.now()}`
			);
		const key = holdFormState(STATE);

		expect(copy.takeFormState(sentWith(key))).toEqual(STATE);
	});
});
