import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'On Bun 1.5, Angular template messages could render in the source language while other text on the same page was translated. The production build now restores tagged templates and their original interpolation values before Angular translates each locale.',
	kind: 'fixed',
	summary: 'Translate Angular template messages in production on Bun 1.5'
};
