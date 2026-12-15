import { describe, expect, test } from 'bun:test';
import {
	pruneRegionImports,
	stripHydrateRegionMarkup,
	stripHydrateRegions
} from '../../../src/build/stripHydrateRegions';

describe('stripHydrateRegions (JSX)', () => {
	test('empties <Hydrate never> and drops imports only it used', () => {
		const source = `import { Hydrate } from '@absolutejs/absolute/react/components';
import { Report } from './Report';
import { Badge } from './Badge';

export const Page = ({ n }: { n: number }) => (
	<main>
		<Badge />
		<Hydrate never>
			<Report n={n > 1 ? n : 1} />
		</Hydrate>
	</main>
);
`;
		const stripped = stripHydrateRegions(source, 'Page.tsx') ?? '';
		expect(stripped).not.toContain('Report');
		expect(stripped).toContain("import { Badge } from './Badge';");
		expect(stripped).toContain(
			"import { Hydrate } from '@absolutejs/absolute/react/components';"
		);
		expect(stripped).toContain('<Hydrate never></Hydrate>');
	});

	test('leaves a file without regions alone', () => {
		expect(stripHydrateRegions('<Hydrate>x</Hydrate>', 'a.tsx')).toBeNull();
	});
});

describe('stripHydrateRegionMarkup (Vue templates)', () => {
	test('a kebab-case use outside the region keeps the import', () => {
		const sfc = `<script setup lang="ts">
import HeavyChart from './HeavyChart.vue';
import Report from './Report.vue';
</script>
<template>
	<heavy-chart />
	<Hydrate never><Report /><HeavyChart /></Hydrate>
</template>
`;
		const stripped = stripHydrateRegionMarkup(sfc) ?? '';
		expect(stripped).toContain(
			"import HeavyChart from './HeavyChart.vue';"
		);
		expect(stripped).not.toContain('Report');
		expect(stripped).toContain('<Hydrate never></Hydrate>');
	});
});

describe('pruneRegionImports', () => {
	test('a Svelte store still read outside keeps its import', () => {
		const original =
			"import { count } from './store';\n{$count}<b>{count}</b>";
		const stripped = "import { count } from './store';\n{$count}";
		expect(pruneRegionImports(original, stripped)).toBe(stripped);
	});

	test('a side-effect import and a partly used import stay', () => {
		const original =
			"import './setup';\nimport { a, b } from './ab';\n<x>{a}{b}</x>";
		const stripped = "import './setup';\nimport { a, b } from './ab';\n{a}";
		expect(pruneRegionImports(original, stripped)).toBe(stripped);
	});
});
