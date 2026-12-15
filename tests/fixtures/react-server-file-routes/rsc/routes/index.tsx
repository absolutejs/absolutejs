import { Counter } from '../components/Counter';

type HomeProps = {
	searchParams: Promise<Record<string, string | string[]>>;
};

const LOAD_DELAY_MS = 20;

const loadItems = async () => {
	await Bun.sleep(LOAD_DELAY_MS);

	return ['alpha', 'beta', 'gamma'];
};

/* An async server component page: it awaits data on the server, reads
 * Next 15's Promise-shaped searchParams, and renders a client counter. */
const Home = async ({ searchParams }: HomeProps) => {
	const items = await loadItems();
	const { tab } = await searchParams;

	return (
		<main>
			<h1 data-testid="home">Home rendered by Bun {Bun.version}</h1>
			<p data-testid="tab">tab={String(tab ?? 'none')}</p>
			<ul>
				{items.map((item) => (
					<li key={item}>{item}</li>
				))}
			</ul>
			<Counter initialCount={5} label="Count" />
		</main>
	);
};

export default Home;
