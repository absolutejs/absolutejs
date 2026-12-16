export declare const manifest: {
	contract: 2;
	identity: {
		name: '@absolutejs/absolute';
		category: string;
		tagline: string;
		description: string;
		docsUrl: string;
	};
	discovery: { intents: string[]; keywords: string[] };
	integration: { mode: 'code-first'; description: string };
	settings: { type: 'object'; properties: Record<string, never> };
	wiring: [];
	requires: { peers: { name: string; range: string }[] };
};
