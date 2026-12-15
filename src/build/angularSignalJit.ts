/* Angular's signal APIs under JIT compilation.
 *
 * `input()`, `model()`, `output()` and the signal queries are plain class
 * fields: nothing about them is visible to the JIT compiler, which learns a
 * component's inputs from decorator metadata. Under AOT the compiler reads
 * the source and knows; under JIT an input written `label = input('')` is
 * simply not an input, so a parent's `[label]` is dropped without a word
 * (and an island's `label` prop fails with NG0315). Angular's CLI runs
 * `angularJitApplicationTransform` for JIT builds for exactly this reason;
 * so does this.
 *
 * Only the metadata the transform writes is taken — the class's static
 * `propDecorators` and the namespace import it refers to — and placed into
 * the ORIGINAL source on lines that already exist (the import before the
 * first line, the member before the class's closing brace). The file is
 * otherwise untouched, so the dev transpiler's sourcemap still points at
 * the lines the author wrote. A file that uses none of these APIs is
 * returned as it is, without starting the compiler at all. */

import type TS from 'typescript';

type AngularJitTransform = (
	program: TS.Program
) => TS.TransformerFactory<TS.SourceFile>;

const SIGNAL_API =
	/\b(?:input|model|output|outputFromObservable|viewChild|viewChildren|contentChild|contentChildren)\s*(?:\.required)?\s*(?:<[^()]*>)?\s*\(/;

const COMPILER_OPTIONS = {
	experimentalDecorators: true,
	isolatedModules: true,
	noLib: true,
	noResolve: true
} as const;

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

const topLevelClasses = (typescript: typeof TS, file: TS.SourceFile) =>
	file.statements.filter(typescript.isClassDeclaration);

const addSignalMetadata = (
	typescript: typeof TS,
	transform: AngularJitTransform,
	fileName: string,
	source: string
) => {
	const options: TS.CompilerOptions = {
		...COMPILER_OPTIONS,
		module: typescript.ModuleKind.ESNext,
		target: typescript.ScriptTarget.ES2022
	};
	const original = typescript.createSourceFile(
		fileName,
		source,
		typescript.ScriptTarget.ES2022,
		true,
		typescript.ScriptKind.TS
	);
	const host = typescript.createCompilerHost(options);
	host.getSourceFile = (name) => (name === fileName ? original : undefined);
	const program = typescript.createProgram([fileName], options, host);
	const result = typescript.transform(
		original,
		[transform(program)],
		options
	);
	const [transformed] = result.transformed;
	if (!transformed) return source;
	const printer = typescript.createPrinter();
	const print = (node: TS.Node) =>
		oneLine(
			printer.printNode(
				typescript.EmitHint.Unspecified,
				node,
				transformed
			)
		);

	const before = topLevelClasses(typescript, original);
	const after = topLevelClasses(typescript, transformed);
	const insertions: { offset: number; text: string }[] = [];
	after.forEach((declaration, index) => {
		const target = before[index];
		const metadata = declaration.members.find(
			(member) =>
				typescript.isPropertyDeclaration(member) &&
				typescript.isIdentifier(member.name) &&
				member.name.text === 'propDecorators'
		);
		if (!target || !metadata) return;
		// Just inside the closing brace.
		insertions.push({
			offset: target.end - 1,
			text: ` ${print(metadata)}`
		});
	});
	result.dispose();
	if (insertions.length === 0) return source;

	const addedImports = transformed.statements
		.filter(typescript.isImportDeclaration)
		.filter((statement) => statement.pos < 0)
		.map(print)
		.join(' ');
	const withMembers = insertions
		.sort((left, right) => right.offset - left.offset)
		.reduce(
			(text, { offset, text: member }) =>
				`${text.slice(0, offset)}${member}${text.slice(offset)}`,
			source
		);

	return addedImports === '' ? withMembers : `${addedImports} ${withMembers}`;
};

let loading: Promise<(fileName: string, source: string) => string> | undefined;

const loadTransform = () => {
	loading ??= Promise.all([
		import('typescript'),
		import('@angular/compiler-cli')
	]).then(([typescript, compiler]) => {
		const typescriptApi = typescript.default;
		const transform: AngularJitTransform = (program) =>
			compiler.angularJitApplicationTransform(program);

		return (fileName: string, source: string) =>
			addSignalMetadata(typescriptApi, transform, fileName, source);
	});

	return loading;
};

const usesSignalApis = (source: string) =>
	source.includes('@angular/core') && SIGNAL_API.test(source);

/** `source` with its signal inputs, models, outputs and queries declared
 *  to Angular's JIT compiler. A file that uses none comes back as it is;
 *  TypeScript and Angular's compiler (about 200 ms) load the first time a
 *  file does, once per process. */
export const addAngularSignalMetadata = async (
	fileName: string,
	source: string
) => {
	if (!usesSignalApis(source)) return source;
	const transformSource = await loadTransform();

	return transformSource(fileName, source);
};
