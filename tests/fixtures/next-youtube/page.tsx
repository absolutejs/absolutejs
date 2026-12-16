import { YouTubeEmbed } from '../../../src/next/thirdParties';

export const Page = () => (
	<html lang="en">
		<head>
			<title>YouTube</title>
		</head>
		<body>
			<YouTubeEmbed
				params="controls=0"
				playlabel="Play the demo"
				style="border-radius: 8px"
				videoid="ogfYd705cRs"
			/>
			<script src="/client.js" type="module" />
		</body>
	</html>
);
