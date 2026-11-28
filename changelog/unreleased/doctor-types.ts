import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: 'absolute doctor --types type-checks the project once with its own TypeScript and tsconfig (incremental off) and reports what that costs: files, the heap the program holds, check time, types and instantiations, and package declarations against your own lines. It names the slowest files to check, packages whose typings are loaded twice (with each copy\'s version), and Eden clients whose type spans more than 150 endpoints. Each is a warning, never a failure; --json includes the full measurement. Type-aware lint and the editor hold this program in every process, so this is where to look when lint runs out of memory.',
	kind: 'added',
	summary: 'absolute doctor --types says what type-checking costs and what drives it',
	symbols: ['measureTypeCost', 'typeCostChecks']
};
