import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		"In development, a Vue or Angular island given a prop it does not declare says so in the server log, once, naming the prop and what happens to it (an Angular island ignores it; a Vue island passes it on as an attribute). Production ignores it at no cost. An Angular island's undeclared props are now dropped on the server, as the browser already did, instead of Angular's NG0303 message."
};
