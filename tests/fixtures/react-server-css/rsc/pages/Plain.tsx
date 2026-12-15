import '../../styles/plain.css';
import { Counter } from '../components/Counter';

/* A page under `pages/` (not a file route) importing a stylesheet from
 * outside the RSC directory. */
export const Plain = async () => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>Plain RSC page</title>
		</head>
		<body>
			<h1 className="plain-heading" data-testid="plain">
				Plain page
			</h1>
			<Counter initialCount={7} />
		</body>
	</html>
);
