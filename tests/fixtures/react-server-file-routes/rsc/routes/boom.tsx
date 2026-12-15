const LOAD_DELAY_MS = 5;

const Boom = async () => {
	await Bun.sleep(LOAD_DELAY_MS);
	throw new Error('the boom page failed to load');
};

export default Boom;
