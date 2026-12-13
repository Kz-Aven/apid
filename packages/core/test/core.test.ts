import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApidError,
  ERROR_CODES,
  validateAgainstSchema,
} from "../../schemas/src/index.ts";
import {
  ApidDatabase,
  ApidGateway,
  assertIsolationPublishGate,
  assertNoDelegationLoop,
  ensureApidDirs,
  loadOrCreateKeyMaterial,
  redactSensitiveValue,
  signPayload,
  verifyPayloadSignature,
} from "../src/index.ts";
import { SimulatedRuntimeExecutor } from "../../runtime-adapters/common/src/index.ts";
import { mapAnetContextIdToDshUuid } from "../../runtime-adapters/dsh/src/index.ts";

test("Ed25519 signing and verification rejects tampered payload", () => {
  const dir = mkdtempSync(join(tmpdir(), "apid-crypto-"));
  try {
    const paths = ensureApidDirs(dir);
    const keys = loadOrCreateKeyMaterial(paths);
    const payload = { serviceId: "python-code-review", version: 1, price: 0 };
    const sig = signPayload(payload, keys.privateKeyPem);
    assert.equal(verifyPayloadSignature(payload, sig, keys.publicKeyPem), true);
    assert.equal(
      verifyPayloadSignature({ ...payload, price: 99 }, sig, keys.publicKeyPem),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Isolation Tier publish gate blocks L1 on public_directory and auto federated", () => {
  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L1",
        serviceRequiredTier: "L1",
        visibility: "public_directory",
        acceptMode: "auto_all",
      }),
    (err: unknown) =>
      err instanceof ApidError && err.code === ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
  );

  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L1",
        serviceRequiredTier: "L1",
        visibility: "federated",
        acceptMode: "auto_trusted_and_federated",
      }),
    (err: unknown) =>
      err instanceof ApidError && err.code === ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
  );

  assert.doesNotThrow(() =>
    assertIsolationPublishGate({
      runtimeActualTier: "L1",
      serviceRequiredTier: "L1",
      visibility: "federated",
      acceptMode: "manual_only",
    }),
  );

  assert.doesNotThrow(() =>
    assertIsolationPublishGate({
      runtimeActualTier: "L0",
      serviceRequiredTier: "L0",
      visibility: "public_directory",
      acceptMode: "auto_all",
    }),
  );
});

test("Delegation loop detection blocks self-in-chain and max hops", () => {
  assert.throws(
    () =>
      assertNoDelegationLoop(
        "aid_self",
        { traceId: "t1", hopCount: 1, maxHops: 3, callerChain: ["aid_a", "aid_self"] },
        3,
      ),
    (err: unknown) => err instanceof ApidError && err.code === ERROR_CODES.ERR_DELEGATION_LOOP,
  );

  assert.throws(
    () =>
      assertNoDelegationLoop(
        "aid_self",
        { traceId: "t1", hopCount: 3, maxHops: 5, callerChain: ["aid_a", "aid_b"] },
        3,
      ),
    (err: unknown) => err instanceof ApidError && err.code === ERROR_CODES.ERR_DELEGATION_LOOP,
  );
});

test("Schema validation enforces required keys, additionalProperties and byte cap", () => {
  const schema = {
    type: "object" as const,
    required: ["code"],
    additionalProperties: false,
    properties: {
      code: { type: "string" as const, maxLength: 10 },
    },
  };
  assert.doesNotThrow(() => validateAgainstSchema({ code: "print(1)" }, schema, 100));
  assert.throws(() => validateAgainstSchema({}, schema, 100));
  assert.throws(() => validateAgainstSchema({ code: "ok", extra: 1 }, schema, 100));
  assert.throws(() => validateAgainstSchema({ code: "01234567890" }, schema, 100));
});

test("DSH contextId mapper produces deterministic UUIDv4 format", () => {
  const a = mapAnetContextIdToDshUuid("anet-conv-123");
  const b = mapAnetContextIdToDshUuid("anet-conv-123");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("Sensitive output redaction masks leaked credentials", () => {
  const cleaned = redactSensitiveValue(
    { summary: "found key sk-secret12345 in log", nested: ["MAGPIE_GATEWAY_KEY"] },
    ["sk-[A-Za-z0-9]+", "MAGPIE_GATEWAY_KEY"],
  ) as { summary: string; nested: string[] };
  assert.equal(cleaned.summary.includes("sk-secret12345"), false);
  assert.equal(cleaned.nested[0], "[REDACTED]");
});

test("Gateway recovers interrupted running tasks on restart without re-execution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apid-recover-"));
  const paths = ensureApidDirs(dir);
  const db = new ApidDatabase(paths.dbPath);
  try {
    const keys = loadOrCreateKeyMaterial(paths);
    const now = new Date().toISOString();
    db.upsertIdentity({
      aid: keys.aid,
      publicKeyPem: keys.publicKeyPem,
      fingerprint: keys.fingerprint,
      displayName: "Test",
      headline: "",
      bio: "",
      domains: [],
      languages: ["zh-CN"],
      status: "ready",
      keySource: "local_ed25519",
      createdAt: now,
      updatedAt: now,
    });
    db.insertTask({
      taskId: "tsk_interrupted_1",
      direction: "inbound",
      serviceId: "python-code-review",
      serviceVersion: 1,
      peerAid: "aid_caller",
      idempotencyKey: "k1",
      traceId: "trc1",
      hopCount: 0,
      state: "running",
      inputDigest: "sha256:abc",
      estimatedModelCostMinor: 0,
      createdAt: now,
      updatedAt: now,
    });
    const gw = new ApidGateway({ db, keys, paths });
    gw.registerExecutor("mock", new SimulatedRuntimeExecutor());
    const recovered = gw.recoverInterruptedTasks();
    assert.equal(recovered, 1);
    const updated = db.getTask("tsk_interrupted_1");
    assert.equal(updated?.state, "failed");
    assert.equal(updated?.errorCode, ERROR_CODES.ERR_NODE_RESTARTED);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
