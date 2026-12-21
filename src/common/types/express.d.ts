import type { AuthContext } from './auth';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      /** Exact bytes received; populated only for routes that need signature verification. */
      rawBody?: Buffer;
    }
  }
}

export {};
