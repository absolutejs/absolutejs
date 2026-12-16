import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"The Next.js conversion converts a `'use server'` module's default export too, which it used to report: routed at `/_next/action/<module>/default`, with a default-exported stand-in, so `import save from './actions'` and `<form action={save}>` work as for named actions."
};
