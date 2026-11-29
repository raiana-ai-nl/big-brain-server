import type { FastifyInstance, FastifySchema } from 'fastify';
import { Ajv, type Options } from 'ajv';
import addFormatsModule from 'ajv-formats';

// ajv-formats ships CJS with a default export; normalise the interop shape.
const addFormats = ((addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ??
  addFormatsModule) as unknown as (ajv: Ajv) => Ajv;

const base: Options = { removeAdditional: true, useDefaults: true, allErrors: false, strict: false };

/**
 * Two validators: request bodies are validated strictly (JSON already has
 * types; coercion would e.g. turn the number 1815 into the string "1815" for
 * a string|number union), while querystring/params/headers — always strings
 * on the wire — are coerced to the declared types.
 */
export function installValidators(app: FastifyInstance): void {
  const bodyAjv = addFormats(new Ajv({ ...base, coerceTypes: false }));
  const urlAjv = addFormats(new Ajv({ ...base, coerceTypes: 'array' }));
  app.setValidatorCompiler<FastifySchema>(({ schema, httpPart }) => {
    const ajv = httpPart === 'body' ? bodyAjv : urlAjv;
    return ajv.compile(schema as object);
  });
}
