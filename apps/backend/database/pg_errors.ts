const PG_FOREIGN_KEY_VIOLATION = "23503";
const USERS_FK_SUFFIX = "_users_user_id_fk";
const MAX_CAUSE_DEPTH = 5;

interface PgErrorLike {
  code?: unknown;
  errno?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

function asPgErrorLike(value: unknown): PgErrorLike | null {
  return typeof value === "object" && value !== null ? (value as PgErrorLike) : null;
}

/**
 * Detects a PostgreSQL foreign-key violation (SQLSTATE 23503) caused by a
 * missing row in `users`. Walks `.cause` because Drizzle wraps driver errors
 * (e.g. Bun's `PostgresError`, which puts SQLSTATE in `errno`) in a query error.
 */
export function isMissingUserForeignKeyError(
  error: unknown,
  expectedConstraint?: string,
): boolean {
  let current: unknown = error;
  for (let depth = 0; current !== null && current !== undefined && depth < MAX_CAUSE_DEPTH; depth++) {
    const candidate = asPgErrorLike(current);
    if (!candidate) return false;

    const sqlState = candidate.errno === PG_FOREIGN_KEY_VIOLATION
      ? PG_FOREIGN_KEY_VIOLATION
      : candidate.code === PG_FOREIGN_KEY_VIOLATION
        ? PG_FOREIGN_KEY_VIOLATION
        : null;

    if (sqlState === PG_FOREIGN_KEY_VIOLATION && typeof candidate.constraint === "string") {
      if (expectedConstraint) {
        return candidate.constraint === expectedConstraint;
      }
      return candidate.constraint.endsWith(USERS_FK_SUFFIX);
    }

    current = candidate.cause;
  }
  return false;
}

/**
 * Runs a DB write and, if PostgreSQL rejects it because the referenced user row
 * does not exist yet (e.g. a user invoked a bot command without `/start`),
 * creates the user and retries the write once.
 */
export async function withMissingUserRecovery<T>(
  operation: () => Promise<T>,
  ensureUser: () => Promise<void>,
  expectedConstraint?: string,
): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (!isMissingUserForeignKeyError(err, expectedConstraint)) {
      throw err;
    }
    await ensureUser();
    return await operation();
  }
}
