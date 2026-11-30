import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  createTokenCipher,
  readTokenEncryptionKey,
  TokenDecryptionError,
} from "../services/tokenEncryption.js";
import { testKey } from "./githubOAuthTestHelpers.js";

test("encrypts and decrypts a GitHub token without exposing plaintext", () => {
  const cipher = createTokenCipher(testKey());
  const token = "ghu_super_secret_access_token";
  const payload = cipher.encrypt(token);

  assert.notEqual(payload, token);
  assert.equal(payload.includes("ghu_super_secret"), false);
  assert.equal(cipher.decrypt(payload), token);
});

test("uses a fresh IV for each encryption of the same token", () => {
  const cipher = createTokenCipher(testKey());
  const first = cipher.encrypt("ghu_same_token");
  const second = cipher.encrypt("ghu_same_token");

  assert.notEqual(first, second);
  assert.equal(cipher.decrypt(first), "ghu_same_token");
  assert.equal(cipher.decrypt(second), "ghu_same_token");
});

test("rejects tampered ciphertext and a wrong key", () => {
  const cipher = createTokenCipher(testKey());
  const parts = cipher.encrypt("ghu_protected_token").split(".");
  parts[3] = `${parts[3].slice(0, 2)}${parts[3][2] === "A" ? "B" : "A"}${parts[3].slice(3)}`;
  const tampered = parts.join(".");

  assert.throws(() => cipher.decrypt(tampered), TokenDecryptionError);
  assert.throws(
    () =>
      createTokenCipher(randomBytes(32)).decrypt(cipher.encrypt("ghu_token")),
    TokenDecryptionError,
  );
  assert.throws(() => cipher.decrypt("not-an-envelope"), TokenDecryptionError);
});

test("requires a base64-encoded 32-byte encryption key", () => {
  assert.throws(
    () => readTokenEncryptionKey({}),
    /GITHUB_TOKEN_ENCRYPTION_KEY must be configured/,
  );
  assert.throws(
    () => readTokenEncryptionKey({ GITHUB_TOKEN_ENCRYPTION_KEY: "short" }),
    /32-byte key/,
  );
  assert.equal(
    readTokenEncryptionKey({
      GITHUB_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    }).length,
    32,
  );
});
