import type { SFCScriptBlock } from '@vue/compiler-sfc';

type Statement = NonNullable<SFCScriptBlock['scriptSetupAst']>[number];
type Binding = Extract<
	Statement,
	{ type: 'VariableDeclaration' }
>['declarations'][number];

const uiName =
	/^(?:count|query|search|searchQuery|filter|category|tab|activeTab|selectedTab|selected|selectedId|open|isOpen|modalOpen|showModal|expanded|page|sort|sortOrder)$/u;
const unsafe =
	/pass|secret|token|auth|session|credential|card|cvc|cvv|otp|pin|payment|pending|busy|loading|saving|confirmed|permission|role|error|private|apiKey/iu;

const localRef = (node: Statement) =>
	node.type === 'ImportDeclaration' &&
	node.source.value === 'vue' &&
	node.specifiers.some(
		(spec) =>
			spec.type === 'ImportSpecifier' &&
			spec.imported.type === 'Identifier' &&
			spec.imported.name === 'ref' &&
			spec.local.name === 'ref'
	);

const describe = (binding: Binding, extra: Set<string>) => {
	const { id, init } = binding;
	if (
		id.type !== 'Identifier' ||
		unsafe.test(id.name) ||
		(!uiName.test(id.name) && !extra.has(id.name))
	)
		return undefined;
	if (
		init?.type !== 'CallExpression' ||
		init.callee.type !== 'Identifier' ||
		init.callee.name !== 'ref' ||
		init.arguments.length !== 1
	)
		return undefined;
	const [arg] = init.arguments;
	if (
		arg?.type !== 'StringLiteral' &&
		arg?.type !== 'BooleanLiteral' &&
		arg?.type !== 'NumericLiteral'
	)
		return undefined;

	return [id.name, arg.value] as const;
};

// Use Vue's existing AST. Only direct local primitive ref literals qualify.
// hmr-preserve lets an author identify additional non-sensitive UI fields.
export const vueUiRefs = (
	block: Pick<SFCScriptBlock, 'scriptSetupAst' | 'attrs'>
) => {
	const nodes = block.scriptSetupAst ?? [];
	const attr = block.attrs['hmr-preserve'];
	if (attr === 'false' || !nodes.some(localRef)) return {};
	const extra = new Set(typeof attr === 'string' ? attr.split(/\s+/u) : []);

	return Object.fromEntries(
		nodes
			.flatMap((node) =>
				node.type === 'VariableDeclaration' && node.kind === 'const'
					? node.declarations
					: []
			)
			.map((binding) => describe(binding, extra))
			.filter((entry) => entry !== undefined)
	);
};
