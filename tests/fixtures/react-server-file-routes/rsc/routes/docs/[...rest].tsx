type DocsProps = { params: { rest: string } };

/* Next 14 style: params read synchronously. */
const Docs = ({ params }: DocsProps) => (
	<p data-testid="docs-rest">docs at {params.rest}</p>
);

export default Docs;
