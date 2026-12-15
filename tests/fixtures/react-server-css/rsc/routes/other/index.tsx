import './other.css';

/* A route with its own plain stylesheet and no client component. */
const Other = async () => (
	<p className="other-note" data-testid="other">
		Another route
	</p>
);

export default Other;
