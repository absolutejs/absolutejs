/** What the server embeds in an Angular page for `angular.localize`: the
 *  request's locale and the translations of the messages that page uses,
 *  keyed by message id, in the `{$PLACEHOLDER}` form Angular's
 *  `loadTranslations` reads. */
export type AngularLocalizePayload = {
	locale: string;
	translations: Record<string, string>;
};
