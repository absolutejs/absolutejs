import { hydrateRoot } from 'react-dom/client';
import { Page } from './page';

hydrateRoot(document, <Page />, {
	onRecoverableError: (error) =>
		console.error(`recoverable: ${String(error)}`)
});
