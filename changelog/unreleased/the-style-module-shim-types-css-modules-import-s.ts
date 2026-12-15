import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		"The style-module-shim types CSS modules: import styles from './page.module.css' gives a class-name map instead of an empty module"
};
