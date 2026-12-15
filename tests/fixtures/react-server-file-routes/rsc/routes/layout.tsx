import type { ReactNode } from 'react';

/* The root layout owns the document, as in a Next App Router app. */
const RootLayout = ({ children }: { children?: ReactNode }) => (
	<html lang="en">
		<head>
			<meta charSet="utf-8" />
			<title>RSC file routes</title>
		</head>
		<body>
			<header data-testid="root-layout">Site header</header>
			{children}
		</body>
	</html>
);

export default RootLayout;
