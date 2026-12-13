import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { verifyPayloadSignature } from "../../../packages/core/src/index.ts";
import { CenterHttpError } from "./types.ts";

export function hashSecretToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateOpaqueToken(prefix: string, byteLength = 24): string {
  return `${prefix}_${randomBytes(byteLength).toString("base64url")}`;
}

export function hashAdminPassword(password: string): string {
  if (password.length < 10) {
    throw new CenterHttpError(400, "ERR_WEAK_PASSWORD", "管理员密码长度至少为 10 位。");
  }
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  return `scrypt$16384$8$1$${salt}$${derived}`;
}

export function verifyAdminPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  try {
    const actual = scryptSync(password, salt, 64, { N, r, p });
    const expected = Buffer.from(expectedHex, "hex");
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export interface ChallengeSignPayload {
  hub_id: string;
  domain: string;
  purpose: string;
  nonce: string;
  expires_at: string;
}

export function verifyHubChallengeSignature(
  payload: ChallengeSignPayload,
  signature: string,
  publicKeyPem: string,
): boolean {
  return verifyPayloadSignature(payload, signature, publicKeyPem);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

export function buildSessionCookie(
  name: string,
  value: string,
  options: { maxAgeSeconds: number; secure: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export class FixedWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  consume(key: string, limit: number, windowMs: number): void {
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = (this.buckets.get(key) ?? []).filter((t) => t > cutoff);
    if (arr.length >= limit) {
      throw new CenterHttpError(429, "ERR_RATE_LIMITED", "请求频率超限，请稍后重试。");
    }
    arr.push(now);
    this.buckets.set(key, arr);
  }
}
