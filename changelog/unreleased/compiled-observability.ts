import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled listeners defer to application error hooks. Access logs use the returned Response status. A 5xx error page marks the page span as failed, and a failed React shell emits one page report while recoverable boundary failures still reach stream reporters.',
	kind: 'fixed',
	summary: 'Align request logs and render tracing with HTTP responses'
};
