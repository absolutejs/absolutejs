// Only raw .ts pages need the JIT fallback. Keep the AOT build API out of
// the dynamic import namespace used by the server page handler.
export { compileAngularFileJIT } from './compileAngular';
