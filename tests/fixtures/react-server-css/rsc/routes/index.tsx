import { Counter } from '../components/Counter';
import styles from './page.module.css';

/* A server component page with a CSS module of its own, a Tailwind
 * utility, and a client component with stylesheets of its own. */
const Home = async () => (
	<main>
		<h1 className={styles.title} data-testid="title">
			Styled on the server
		</h1>
		<p className="underline" data-testid="tailwind">
			Tailwind utility
		</p>
		<Counter initialCount={1} />
	</main>
);

export default Home;
