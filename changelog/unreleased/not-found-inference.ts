import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'The page 404 handler lets Elysia skip parsing headers, cookies and query parameters on successful routes that do not use them.',
	kind: 'changed',
	summary: 'Avoid unnecessary request parsing on successful routes'
};
