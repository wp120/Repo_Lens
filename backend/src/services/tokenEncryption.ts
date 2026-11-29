import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const TOKEN_FORMAT_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class TokenDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenDecryptionError";
  }
}

export interface TokenCipher {
  encrypt(plaintext: string): string;
  decrypt(payload: string): string;
}

export function readTokenEncryptionKey(
  env: Record<string, string | undefined> = process.env,
): Buffer {
  const encoded = env.GITHUB_TOKEN_ENCRYPTION_KEY?.trim();
  if (!encoded) {
    throw new Error("GITHUB_TOKEN_ENCRYPTION_KEY must be configured.");
  }

  const key = Buffer.from(encoded, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(
      "GITHUB_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.",
    );
  }
  return key;
}

/**
 * AES-256-GCM envelope encryption for GitHub credentials. Each value carries
 * its own random IV and authentication tag, so identical tokens do not produce
 * identical ciphertext and tampering is detected on decryption.
 */
export function createTokenCipher(
  key: Buffer = readTokenEncryptionKey(),
): TokenCipher {
  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      return [
        TOKEN_FORMAT_VERSION,
        iv.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
        ciphertext.toString("base64url"),
      ].join(".");
    },

    decrypt(payload: string): string {
      const parts = payload.split(".");
      if (parts.length !== 4 || parts[0] !== TOKEN_FORMAT_VERSION) {
        throw new TokenDecryptionError(
          "Stored GitHub credential has an unrecognized format.",
        );
      }

      try {
        const iv = Buffer.from(parts[1], "base64url");
        const tag = Buffer.from(parts[2], "base64url");
        const ciphertext = Buffer.from(parts[3], "base64url");
        if (
          iv.length !== IV_BYTES ||
          tag.length !== TAG_BYTES ||
          ciphertext.length === 0
        ) {
          throw new Error("Invalid encryption envelope.");
        }

        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        throw new TokenDecryptionError(
          "Stored GitHub credential could not be decrypted.",
        );
      }
    },
  };
}
