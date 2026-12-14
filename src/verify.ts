import type { Result, VerifyOptions } from './types.ts';

/** Runs the project's tests, judges every pass, breaks the app from outside and runs again. */
export async function verify(_options: VerifyOptions = {}): Promise<Result> {
  throw new Error('verify is not built yet.');
}
