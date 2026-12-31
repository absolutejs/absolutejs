import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'When replicas start together, one can remove its temporary asset directory while another scans the archive. Cleanup now skips directories that have already disappeared and still reports other filesystem errors.',
	kind: 'fixed',
	summary: 'Keep retained client assets available during concurrent startup'
};
