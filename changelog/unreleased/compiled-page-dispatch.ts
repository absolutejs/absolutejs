import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled servers route page requests through the production handler so form posts, route data, guards, partial rendering and revalidation work on captured pages. The first page request now initializes the application. Public assets still load directly.',
	kind: 'fixed',
	summary: 'Honor production page handling in compiled servers'
};
