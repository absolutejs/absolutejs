import type { ReactNode } from 'react';
import './globals.css';

/* The root layout owns the document and imports the app's global
 * stylesheet, as a Next App Router root layout does. */
const RootLayout = ({ children }: { children?: ReactNode }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>RSC CSS</title>
		</head>
		<body>{children}</body>
	</html>
);

export default RootLayout;
