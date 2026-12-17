import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../passwords";

// Synthetic fixture generated independently using argon2-cffi low_level.hash_secret:
// password UTF-8, salt "vibress-test-241", Argon2id v19,
// memory 65536 KiB, time 3, parallelism 4, output 32 bytes.
// Not a real account credential.
const FIXTURE_PASSWORD = "Vibress-test-password-241!";
const CANONICAL_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$dmlicmVzcy10ZXN0LTI0MQ$OROcja0FlIxrmOdFVIJo2thQnXVWPw5lxxvdHeru0dU";
const LEGACY_HASH = CANONICAL_HASH.replace(
  "m=65536,t=3,p=4",
  "m=65536,p=4,t=3",
);

describe("Argon2 PHC compatibility", () => {
  it.each([CANONICAL_HASH, LEGACY_HASH])(
    "verifies a synthetic stored Argon2id fixture and rejects a wrong password",
    async (hash) => {
      expect(await verifyPassword(hash, FIXTURE_PASSWORD)).toBe(true);
      expect(await verifyPassword(hash, "Incorrect-test-password")).toBe(false);
    },
    15000,
  );

  it.each(["Vibress-new-test-password!", "كلمة مرور تجريبية آمنة ٢٤١", "a".repeat(12), "a".repeat(128)])(
    "generates canonical PHC parameter order and round-trips permitted passwords",
    async (password) => {
      const hash = await hashPassword(password);
      expect(hash).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
      expect(await verifyPassword(hash, password)).toBe(true);
      expect(await verifyPassword(hash, password.slice(0, -1) + "!wrong")).toBe(false);
    },
    15000,
  );

  it("keeps the existing password length boundaries", async () => {
    await expect(hashPassword("a".repeat(11))).rejects.toThrow();
    await expect(hashPassword("a".repeat(129))).rejects.toThrow();
    expect(await verifyPassword(CANONICAL_HASH, "a".repeat(129))).toBe(false);
  });

  it.each(["", "not-a-phc-string", "$argon2id$v=19$m=65536,t=3,p=4$"])(
    "fails closed for malformed stored hashes",
    async (hash) => {
      expect(await verifyPassword(hash, FIXTURE_PASSWORD)).toBe(false);
    },
  );
});
