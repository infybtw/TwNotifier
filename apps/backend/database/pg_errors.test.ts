import { describe, expect, test } from "bun:test";
import { isMissingUserForeignKeyError, withMissingUserRecovery } from "./pg_errors";

function makeDrizzleFollowUserFkError() {
  const cause = Object.assign(new Error("insert or update on table \"users_follows\" violates foreign key constraint"), {
    name: "PostgresError",
    code: "ERR_POSTGRES_SERVER_ERROR",
    errno: "23503",
    detail: 'Key (user_id)=(1365802901) is not present in table "users".',
    severity: "ERROR",
    schema: "public",
    table: "users_follows",
    constraint: "users_follows_user_id_users_user_id_fk",
  });
  return Object.assign(new Error("Failed query: insert into \"users_follows\" ..."), {
    query: 'insert into "users_follows" ...',
    params: [1365802901, 28389690, "kick", "2026-12-10T21:13:45.804Z"],
    cause,
  });
}

describe("isMissingUserForeignKeyError", () => {
  test("matches Drizzle-wrapped Bun PostgresError for users_follows user FK", () => {
    const err = makeDrizzleFollowUserFkError();
    expect(isMissingUserForeignKeyError(err)).toBe(true);
    expect(isMissingUserForeignKeyError(err, "users_follows_user_id_users_user_id_fk")).toBe(true);
  });

  test("matches direct PostgresError with code 23503", () => {
    const err = {
      code: "23503",
      constraint: "users_settings_user_id_users_user_id_fk",
    };
    expect(isMissingUserForeignKeyError(err)).toBe(true);
    expect(isMissingUserForeignKeyError(err, "users_settings_user_id_users_user_id_fk")).toBe(true);
  });

  test("rejects foreign key errors for a different constraint", () => {
    const err = {
      cause: {
        errno: "23503",
        constraint: "users_follows_platform_channel_id_channels_platform_channel_id_fk",
      },
    };
    expect(isMissingUserForeignKeyError(err)).toBe(false);
    expect(isMissingUserForeignKeyError(err, "users_follows_user_id_users_user_id_fk")).toBe(false);
  });

  test("rejects when expectedConstraint does not match another user FK", () => {
    const err = makeDrizzleFollowUserFkError();
    expect(isMissingUserForeignKeyError(err, "users_settings_user_id_users_user_id_fk")).toBe(false);
  });

  test("rejects non-23503 errors and primitives", () => {
    expect(isMissingUserForeignKeyError({ cause: { errno: "23505", constraint: "users_user_id_unique" } })).toBe(false);
    expect(isMissingUserForeignKeyError(new Error("boom"))).toBe(false);
    expect(isMissingUserForeignKeyError(null)).toBe(false);
    expect(isMissingUserForeignKeyError("23503")).toBe(false);
  });
});

describe("withMissingUserRecovery", () => {
  test("returns result immediately when operation succeeds", async () => {
    let ensured = 0;
    const result = await withMissingUserRecovery(
      async () => "ok",
      async () => { ensured++; },
      "users_follows_user_id_users_user_id_fk",
    );
    expect(result).toBe("ok");
    expect(ensured).toBe(0);
  });

  test("creates missing user and retries once on matching 23503", async () => {
    let attempts = 0;
    let ensured = 0;
    const result = await withMissingUserRecovery(
      async () => {
        attempts++;
        if (attempts === 1) throw makeDrizzleFollowUserFkError();
        return "created";
      },
      async () => { ensured++; },
      "users_follows_user_id_users_user_id_fk",
    );
    expect(result).toBe("created");
    expect(attempts).toBe(2);
    expect(ensured).toBe(1);
  });

  test("does not create user or retry on unrelated errors", async () => {
    let ensured = 0;
    const channelFkError = {
      cause: {
        errno: "23503",
        constraint: "users_follows_platform_channel_id_channels_platform_channel_id_fk",
      },
    };
    await expect(withMissingUserRecovery(
      async () => { throw channelFkError; },
      async () => { ensured++; },
      "users_follows_user_id_users_user_id_fk",
    )).rejects.toBe(channelFkError);
    expect(ensured).toBe(0);
  });

  test("propagates error if retry also fails without looping", async () => {
    let attempts = 0;
    let ensured = 0;
    const err = makeDrizzleFollowUserFkError();
    await expect(withMissingUserRecovery(
      async () => {
        attempts++;
        throw err;
      },
      async () => { ensured++; },
      "users_follows_user_id_users_user_id_fk",
    )).rejects.toBe(err);
    expect(attempts).toBe(2);
    expect(ensured).toBe(1);
  });
});
