import { beginAbsoluteMobileBuild } from '../mobile/buildCapture';
import { AbsoluteMobileRequirementsError } from '../mobile/requirements';

/** Start the mobile half of a production build. Unmet requirements are the
 * project's to fix, so they end the command as a report, not a stack trace. */
export const beginMobileBuild = (
	options: Parameters<typeof beginAbsoluteMobileBuild>[0]
) => {
	try {
		const capture = beginAbsoluteMobileBuild(options);
		for (const { detail, fix } of capture.unverified)
			console.warn(
				`\x1b[33m[mobile] ${detail}${fix ? `\n  ${fix}` : ''}\x1b[0m`
			);

		return capture;
	} catch (error) {
		if (!(error instanceof AbsoluteMobileRequirementsError)) throw error;
		console.error(`\x1b[31m${error.message}\x1b[0m`);

		return process.exit(1);
	}
};
