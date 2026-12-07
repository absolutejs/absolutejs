import { createRoot } from 'react-dom/client';
import { lazyRoute } from '../../../src/react/router/lazyRoute';

const Page = ({ revision }: { revision: number }) => (
	<section>
		<h1>Billing {revision}</h1>
		<input aria-label="Draft" />
	</section>
);

const ready = Promise.withResolvers<void>();
const Billing = lazyRoute(
	async () => {
		await ready.promise;

		return { Page };
	},
	'Page',
	{ pending: <p>Loading billing</p> }
);

document
	.querySelector('button')
	?.addEventListener('click', () => ready.resolve());
const mount = document.querySelector('main');
if (mount) {
	const root = createRoot(mount);
	root.render(<Billing revision={1} />);
	document.querySelector('#rerender')?.addEventListener('click', () => {
		root.render(<Billing revision={2} />);
	});
}
