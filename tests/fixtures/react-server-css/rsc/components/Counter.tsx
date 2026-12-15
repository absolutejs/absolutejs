'use client';

import { useState } from 'react';
import styles from './Counter.module.css';
import './counter.css';

/* A client component whose CSS module and plain stylesheet only it
 * imports: the server components never see them. */
export const Counter = ({ initialCount }: { initialCount: number }) => {
	const [count, setCount] = useState(initialCount);

	return (
		<section className="counter-frame" data-testid="counter-frame">
			<button
				className={`${styles.button} italic`}
				data-testid="counter"
				onClick={() => setCount((value) => value + 1)}
				type="button"
			>
				Count: {count}
			</button>
		</section>
	);
};
