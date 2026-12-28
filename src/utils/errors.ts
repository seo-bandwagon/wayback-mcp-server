import { ZodError } from 'zod';
import { WaybackApiError, ERROR_CODES } from '../types/index.js';

/**
 * Turn any thrown value into a readable message, never "[object Object]"
 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    // fetch() reports only "fetch failed"; the reason is in its cause
    const cause = error.cause instanceof Error ? error.cause.message : '';
    return cause ? `${error.message}: ${cause}` : error.message || error.name;
  }

  if (typeof error === 'object' && error !== null) {
    const { message } = error as { message?: unknown };
    if (typeof message === 'string' && message) return message;

    try {
      return JSON.stringify(error);
    } catch {
      return 'Unknown error (the thrown value could not be read)';
    }
  }

  return String(error);
}

export function formatError(error: unknown): { error: { code: string; message: string; details?: Record<string, unknown> } } {
  if (error instanceof WaybackApiError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details && { details: error.details })
      }
    };
  }

  if (error instanceof ZodError) {
    return {
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')
      }
    };
  }

  if (error instanceof Error) {
    return {
      error: {
        code: 'UNKNOWN_ERROR',
        message: describeError(error)
      }
    };
  }

  return {
    error: {
      code: 'UNKNOWN_ERROR',
      message: describeError(error)
    }
  };
}
