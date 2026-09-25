/** Typed application error. `code` is stable and machine-readable; safe to return to clients. */
export class RelayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RelayError';
  }
}

export const notFound = (what: string) => new RelayError('not_found', `${what} not found`, 404);
export const forbidden = (why = 'Forbidden') => new RelayError('forbidden', why, 403);
export const conflict = (why: string, details?: unknown) => new RelayError('conflict', why, 409, details);
export const invalid = (why: string, details?: unknown) => new RelayError('invalid_request', why, 422, details);
