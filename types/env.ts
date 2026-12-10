import type { Static, TObject, TProperties } from 'typebox';

export type InferEnv<T extends TProperties> = Readonly<Static<TObject<T>>>;
