import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Standalone JIT builds group small private dependency files into compressed blocks of up to 1 MiB before compression. Extraction restores every original path and byte. Public assets and AOT builds retain their existing storage format.',
	kind: 'fixed',
	summary: 'Reduce the size of standalone JIT executables'
};
