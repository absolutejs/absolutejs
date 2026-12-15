type ErrorPageProps = { error: { message: string; name: string } };

const ErrorPage = ({ error }: ErrorPageProps) => (
	<p data-testid="route-error">Something went wrong: {error.name}</p>
);

export default ErrorPage;
