import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'An island with a persist key keeps its live instance across an HTMX swap that brings markup for the same key, and takes the new props; HTML and HTMX <absolute-island> elements accept persist'
};
