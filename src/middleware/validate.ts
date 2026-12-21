import type { ZodTypeAny, z } from 'zod';
import { zodToAppError } from '../common/errors/error-handler';

/** Parses input with a Zod schema, throwing the API's standard VALIDATION_ERROR. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw zodToAppError(result.error);
  return result.data as z.infer<S>;
}
