import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"The Next.js conversion moves more inline `'use server'` functions: what they use from their file is copied into the generated module (functions, classes, types, constants) or, for state, moved to a module the file and the actions share; the component's functions and classes they call come with them. Only a top-level variable the file assigns again still needs moving by hand. When it moves any, the conversion adds `ABSOLUTE_SECRET` to `.env.example` and a note to the README."
};
