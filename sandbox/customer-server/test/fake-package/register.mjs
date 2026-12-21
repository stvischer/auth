// `node --import ./register.mjs server.mjs` makes `@stvischer/auth-server` resolve to the fake below.
// Used only by lifecycle.test.mjs to run the real entry point without the real package.
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
      export async function resolve(specifier, context, next) {
        if (specifier === '@stvischer/auth-server') {
          return { url: ${JSON.stringify(new URL('./index.mjs', import.meta.url).href)}, shortCircuit: true };
        }
        return next(specifier, context);
      }`),
);
