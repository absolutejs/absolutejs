import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

// The main entry and the precompiled components subpath each carry a copy of
// the token module. A page that provides i18n through one and translates
// through the other (TPipe) only works if both copies hand out one token.
const tokenModule = resolve(
	import.meta.dir,
	'../../../src/angular/components/i18n.token.ts'
);

test('two copies of the i18n token module share one token', async () => {
	const first = await import(tokenModule);
	// The query string makes Bun evaluate the module a second time.
	const second = await import(`${tokenModule}?second-copy`);

	expect(second).not.toBe(first);
	expect(second.ABSOLUTE_I18N).toBe(first.ABSOLUTE_I18N);
});
