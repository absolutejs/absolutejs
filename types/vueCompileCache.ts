/** Primary reason a Vue component required compilation instead of disk reuse. */
export type VueCompileCacheMissReason =
	| 'cache-disabled'
	| 'entry-invalid'
	| 'entry-missing'
	| 'external-style-dependency'
	| 'fingerprint-unavailable'
	| 'key-changed'
	| 'read-failed'
	| 'type-dependency-changed'
	| 'uncacheable-child';
