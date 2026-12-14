import { createRoot, hydrateRoot } from 'react-dom/client';
import { ClientOnly, Page } from './page';

const client = document.getElementById('client');
hydrateRoot(document, <Page />, {
	onRecoverableError: (error) =>
		console.error(`recoverable: ${String(error)}`)
});
// A separate root, created after hydration: everything in it is made by React in the browser.
if (client) {
	const root = document.createElement('div');
	document.body.append(root);
	createRoot(root).render(<ClientOnly />);
}
