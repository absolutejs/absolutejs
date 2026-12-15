import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'React Server Components pages and file routes link the CSS their server and client components import (global stylesheets, CSS modules, Tailwind through PostCSS) in <head>, one hashed asset per stylesheet, per route'
};
