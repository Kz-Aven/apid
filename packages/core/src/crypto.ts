import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ApidPaths } from "./state-dir.ts";

export interface SigningKeyMaterial {
  aid: string;
  fingerprint: string;
  publicKeyPem: string;
  privateKeyPem: string;
  keySource: "anet_managed" | "local_ed25519";
}

export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalize(item)).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return (
    "{" +
    entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",") +
    "}"
  );
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function digestObject(value: unknown): string {
  return `sha256:${sha256Hex(canonicalize(value))}`;
}

export function computeKeyFingerprint(publicKeyPem: string): string {
  const pubKey = createPublicKey(publicKeyPem);
  const der = pubKey.export({ type: "spki", format: "der" });
  return sha256Hex(der).slice(0, 32);
}

export function deriveLocalAid(publicKeyPem: string): string {
  return `aid_ed25519_${computeKeyFingerprint(publicKeyPem)}`;
}

export function loadOrCreateKeyMaterial(
  paths: ApidPaths,
  externalAid?: string,
): SigningKeyMaterial {
  let privateKeyPem: string;
  let publicKeyPem: string;

  if (existsSync(paths.privateKeyPath) && existsSync(paths.publicKeyPath)) {
    privateKeyPem = readFileSync(paths.privateKeyPath, "utf8");
    publicKeyPem = readFileSync(paths.publicKeyPath, "utf8");
  } else {
    const pair = generateKeyPairSync("ed25519");
    privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    writeFileSync(paths.privateKeyPath, privateKeyPem, { mode: 0o600 });
    writeFileSync(paths.publicKeyPath, publicKeyPem, { mode: 0o600 });
    try {
      chmodSync(paths.privateKeyPath, 0o600);
      chmodSync(paths.publicKeyPath, 0o600);
    } catch {
      // Ignore chmod errors
    }
  }

  const fingerprint = computeKeyFingerprint(publicKeyPem);
  const aid = externalAid && externalAid.trim().length > 0
    ? externalAid.trim()
    : deriveLocalAid(publicKeyPem);

  return {
    aid,
    fingerprint,
    publicKeyPem,
    privateKeyPem,
    keySource: externalAid ? "anet_managed" : "local_ed25519",
  };
}

export function signPayload(payload: unknown, privateKeyPem: string): string {
  const data = Buffer.from(canonicalize(payload), "utf8");
  const key = createPrivateKey(privateKeyPem);
  const sig = cryptoSign(null, data, key);
  return `ed25519:${sig.toString("base64")}`;
}

export function verifyPayloadSignature(
  payload: unknown,
  signature: string,
  publicKeyPem: string,
): boolean {
  if (!signature || !signature.startsWith("ed25519:")) {
    return false;
  }
  try {
    const rawSig = Buffer.from(signature.slice("ed25519:".length), "base64");
    const data = Buffer.from(canonicalize(payload), "utf8");
    const key = createPublicKey(publicKeyPem);
    return cryptoVerify(null, data, key, rawSig);
  } catch {
    return false;
  }
}
