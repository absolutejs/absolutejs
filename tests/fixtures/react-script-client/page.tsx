import { useState } from 'react';
import { Script } from '../../../src/react/components/Script';

/* Counts how often each script runs, by name. */
const counter = (name: string) =>
	`window.__runs = window.__runs || {}; window.__runs["${name}"] = (window.__runs["${name}"] || 0) + 1;`;

/** Rendered on the server and hydrated: its script is sent with the page. */
export const ClientOnly = () => {
	const [renders, setRenders] = useState(1);

	return (
		<div>
			<Script code={counter('fresh')} id="fresh" />
			<Script code={counter('anonymous')} />
			<Script code={counter('shared')} id="shared" />
			<Script src="/external.js" />
			<Script
				code='{"@context":"https://schema.org"}'
				type="application/ld+json"
			/>
			<button
				id="again"
				onClick={() => setRenders(renders + 1)}
				type="button"
			>
				render {renders}
			</button>
		</div>
	);
};
export const Page = () => (
	<html lang="en">
		<head>
			<title>Script</title>
		</head>
		<body>
			<Script code={counter('hydrated')} id="hydrated" />
			<div id="client" />
			<script src="/client.js" type="module" />
		</body>
	</html>
);
