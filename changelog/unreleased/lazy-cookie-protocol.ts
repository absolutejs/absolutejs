import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'The form action hook checks the request protocol and proxy headers only when issuing a CSRF cookie. Existing secure cookie rules still apply.',
	kind: 'changed',
	summary: 'Skip protocol detection for responses without a new CSRF cookie'
};
