/**
 * The guard operations module, exercised directly (issue #724).
 *
 * `guardOps.ts` is the operator-action layer: every write funnels through the
 * wallet-signed simulate → sign → submit path, and every read carries its own
 * success or failure. Most of its exported surface takes an `rpc.Server`, so
 * this file pins the parts that must hold without a network:
 *
 *   - the pure classifiers (`classifyDeploySteps`, `describeAuthorization`)
 *     and their boundaries: no steps, a cancelled step, a rejected step;
 *   - the typed refusals. Bad input to a write — an agent key that is not 32
 *     bytes of hex, a policy draft the form rejects — must come back as a
 *     result the panel can render, never as a thrown exception, and must not
 *     touch the network or prompt the wallet;
 *   - the error paths of the RPC boundary: an unreachable account, a failed
 *     prepare, a ledger-entry read that throws all become typed values.
 *
 * The server and signer are deterministic doubles. The signer counts every
 * request, so any path that reaches the wallet when it should not fails loudly.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Address, Operation, xdr, type rpc } from "@stellar/stellar-sdk";
import {
  GuardOperationError,
  artifactCodePresent,
  classifyDeploySteps,
  describeAuthorization,
  freezeGuard,
  initializeGuard,
  installPolicy,
  revokePolicy,
  rotateAgentKey,
  submitOperation,
  unfreezeGuard,
  type DeployStep,
} from "../../lib/guard/guardOps.ts";
import { PHASE1_ARTIFACT } from "../../lib/guard/network.ts";
import { EMPTY_DRAFT, type PolicyDraft } from "../../lib/guard/policyForm.ts";
import type { InvokeResult, WalletSigner } from "../../lib/guard/submit.ts";
import { clearAnnouncements, pendingAnnouncements } from "../../lib/guard/useAnnounce.ts";

const SOURCE = "GAOBCRXTCO4ZCBNHALJUMJJ5JDXNOUZ7U6VZJX4UBTXAHQEO66IPU6PH";
const GUARD = "CAYJZT4XH5SWDXNR7MZJCCUBIDAT2KZDDUTZ7OZQEMKCPJGD4P3X4CU7";
const OTHER = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const VALID_AGENT_KEY_HEX = "ab".repeat(32);

/**
 * A signer that refuses to sign and counts what it was asked to do. A path that
 * is expected to stop before the wallet therefore reports zero here.
 */
function recordingSigner() {
  const calls = { signTransaction: 0, signAuthEntry: 0 };
  return {
    calls,
    signer: {
      address: SOURCE,
      async signTransaction(): Promise<string> {
        calls.signTransaction += 1;
        throw new Error("test signer must not be asked to sign a transaction");
      },
      async signAuthEntry(): Promise<string> {
        calls.signAuthEntry += 1;
        throw new Error("test signer must not be asked to sign an auth entry");
      },
    } satisfies WalletSigner,
  };
}

/**
 * A tiny server double. Every method is a counter first, so a test can assert
 * that a refused operation never reached the next stage. `getAccount` and
 * `prepareTransaction` throw when configured to, and `getLedgerEntries` returns
 * whatever the test supplied (or throws it).
 */
class FakeServer {
  calls = { getAccount: 0, prepareTransaction: 0, sendTransaction: 0, getLedgerEntries: 0 };

  constructor(
    private readonly options: {
      account?: { fail?: boolean };
      prepare?: { fail?: boolean; message?: string };
      ledgerEntries?: { fail?: boolean; entries?: unknown[] };
    } = {},
  ) {}

  async getAccount(): Promise<{ sequenceNumber: () => string }> {
    this.calls.getAccount += 1;
    if (this.options.account?.fail) throw new Error("account not found");
    return { sequenceNumber: () => "12345" };
  }

  async prepareTransaction(): Promise<never> {
    this.calls.prepareTransaction += 1;
    throw new Error(this.options.prepare?.message ?? "prepare refused");
  }

  async getLedgerEntries(): Promise<{ entries: unknown[] }> {
    this.calls.getLedgerEntries += 1;
    if (this.options.ledgerEntries?.fail) throw new Error("rpc unavailable");
    return { entries: this.options.ledgerEntries?.entries ?? [] };
  }

  async sendTransaction(): Promise<never> {
    this.calls.sendTransaction += 1;
    throw new Error("test server must not broadcast");
  }
}

function serverOf(fake: FakeServer): rpc.Server {
  return fake as unknown as rpc.Server;
}

// ── GuardOperationError ─────────────────────────────────────────────────────

describe("GuardOperationError", () => {
  test("is an Error with its own name and the message it was given", () => {
    const error = new GuardOperationError("refusing to deploy");
    assert.ok(error instanceof Error);
    assert.ok(error instanceof GuardOperationError);
    assert.equal(error.name, "GuardOperationError");
    assert.equal(error.message, "refusing to deploy");
  });
});

// ── classifyDeploySteps ─────────────────────────────────────────────────────

function step(label: string, result: InvokeResult): DeployStep {
  return { label, result };
}

const REFUSED: InvokeResult = {
  kind: "refused",
  stage: "enforcement",
  detail: "guard refused the call",
  diagnosticEvents: [],
};
const CANCELLED: InvokeResult = { kind: "cancelled", detail: "wallet declined" };
const FAILED: InvokeResult = {
  kind: "failed",
  hash: "a".repeat(64),
  detail: "included and rejected",
  diagnosticEvents: [],
};
const SUBMITTED: InvokeResult = {
  kind: "submitted",
  hash: "b".repeat(64),
  status: "SUCCESS",
  ledger: 42,
  events: null,
};

describe("classifyDeploySteps", () => {
  test("no steps at all is a refusal, not a crash and not a creation", () => {
    assert.deepEqual(classifyDeploySteps([]), {
      kind: "refused",
      detail: "no deploy step ran",
      landed: [],
    });
  });

  test("a last submitted step means the create landed", () => {
    const progress = classifyDeploySteps([step("upload", SUBMITTED), step("create", SUBMITTED)]);
    assert.deepEqual(progress, { kind: "created" });
  });

  test("a declined signature is its own outcome and names what already landed", () => {
    const progress = classifyDeploySteps([step("upload", SUBMITTED), step("create", CANCELLED)]);
    assert.deepEqual(progress, {
      kind: "declined",
      detail: "wallet declined",
      landed: ["upload"],
    });
  });

  test("a rejection after inclusion is a failure, with every landed step named in order", () => {
    const progress = classifyDeploySteps([
      step("upload", REFUSED),
      step("upload (retry)", SUBMITTED),
      step("create", FAILED),
    ]);
    assert.deepEqual(progress, {
      kind: "failed",
      detail: "included and rejected",
      landed: ["upload (retry)", "create"],
    });
  });

  test("a pre-broadcast refusal carries its detail and does not count as landed", () => {
    const progress = classifyDeploySteps([step("create", REFUSED)]);
    assert.deepEqual(progress, {
      kind: "refused",
      detail: "guard refused the call",
      landed: [],
    });
  });

  test("a submitted step followed by a refusal is classified by the last step", () => {
    const progress = classifyDeploySteps([step("upload", SUBMITTED), step("create", REFUSED)]);
    assert.deepEqual(progress, {
      kind: "refused",
      detail: "guard refused the call",
      landed: ["upload"],
    });
  });
});

// ── describeAuthorization ───────────────────────────────────────────────────

function rootInvocation(): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(GUARD).toScAddress(),
        functionName: "freeze",
        args: [],
      }),
    ),
    subInvocations: [],
  });
}

function sourceAccountEntry(): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: rootInvocation(),
  });
}

function addressEntry(address: string, v2 = false): xdr.SorobanAuthorizationEntry {
  const inner = new xdr.SorobanAddressCredentials({
    address: Address.fromString(address).toScAddress(),
    nonce: xdr.Int64.fromString("0"),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(inner)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(inner),
    rootInvocation: rootInvocation(),
  });
}

describe("describeAuthorization", () => {
  test("a source-account credential needs no address and no separate signature", () => {
    assert.deepEqual(describeAuthorization(sourceAccountEntry()), {
      kind: "source_account",
      address: null,
    });
  });

  test("a legacy address credential reports its address", () => {
    assert.deepEqual(describeAuthorization(addressEntry(SOURCE)), {
      kind: "address",
      address: SOURCE,
    });
  });

  test("a V2 address credential reads the CAP-71 payload, not a missing legacy one", () => {
    assert.deepEqual(describeAuthorization(addressEntry(GUARD, true)), {
      kind: "address",
      address: GUARD,
    });
  });

  test("classifying one entry never mutates it", () => {
    const entry = addressEntry(SOURCE);
    const before = entry.toXDR("base64");
    describeAuthorization(entry);
    assert.equal(entry.toXDR("base64"), before);
  });
});

// ── Agent key validation (initializeGuard, rotateAgentKey) ──────────────────

describe("agent key validation returns typed refusals, never throws", () => {
  const badKeys: Array<[string, string, RegExp]> = [
    ["empty", "", /is empty/],
    ["whitespace only", "   ", /is empty/],
    ["not hex", "zz".repeat(32), /is not hex/],
    ["odd-length hex", "abc", /could not be decoded|odd-length/],
    ["too short", "1234", /must be 32 raw Ed25519 bytes, got 2/],
    ["too long", "ab".repeat(33), /must be 32 raw Ed25519 bytes, got 33/],
  ];

  for (const [name, hex, expected] of badKeys) {
    test(`initializeGuard: ${name} is refused before any RPC or wallet request`, async () => {
      clearAnnouncements();
      const server = new FakeServer();
      const { signer, calls } = recordingSigner();
      const result = await initializeGuard({
        server: serverOf(server),
        signer,
        guard: GUARD,
        agentPubkeyHex: hex,
      });
      assert.equal(result.kind, "refused");
      if (result.kind !== "refused") return;
      assert.equal(result.stage, "discovery");
      assert.match(result.detail, expected);
      assert.deepEqual(result.diagnosticEvents, []);
      assert.equal(server.calls.getAccount, 0, "no RPC call for rejected input");
      assert.equal(calls.signTransaction, 0);
      assert.equal(calls.signAuthEntry, 0);
    });

    test(`rotateAgentKey: ${name} is refused before any RPC or wallet request`, async () => {
      clearAnnouncements();
      const server = new FakeServer();
      const { signer, calls } = recordingSigner();
      const result = await rotateAgentKey({
        server: serverOf(server),
        signer,
        guard: GUARD,
        newAgentPubkeyHex: hex,
      });
      assert.equal(result.kind, "refused");
      if (result.kind !== "refused") return;
      assert.equal(result.stage, "discovery");
      assert.match(result.detail, /new agent public key/);
      assert.match(result.detail, expected);
      assert.equal(server.calls.getAccount, 0);
      assert.equal(calls.signTransaction, 0);
      assert.equal(calls.signAuthEntry, 0);
    });
  }

  test("a valid key still refuses cleanly when the account cannot be loaded", async () => {
    clearAnnouncements();
    const server = new FakeServer({ account: { fail: true } });
    const { signer, calls } = recordingSigner();
    const result = await initializeGuard({
      server: serverOf(server),
      signer,
      guard: GUARD,
      agentPubkeyHex: `  ${VALID_AGENT_KEY_HEX}  `,
    });
    assert.equal(result.kind, "refused");
    if (result.kind !== "refused") return;
    assert.equal(result.stage, "discovery");
    assert.match(result.detail, /could not load account/);
    assert.equal(server.calls.getAccount, 1);
    assert.equal(calls.signTransaction, 0, "an unreachable account is never signed for");
    assert.equal(calls.signAuthEntry, 0);
  });

  test("a refusal is announced to the screen reader as nothing broadcast", async () => {
    clearAnnouncements();
    const server = new FakeServer({ account: { fail: true } });
    const { signer } = recordingSigner();
    const result = await submitOperation({
      server: serverOf(server),
      signer,
      operation: Operation.invokeContractFunction({
        contract: GUARD,
        function: "freeze",
        args: [],
      }),
      label: "freeze",
    });
    assert.equal(result.kind, "refused");
    assert.ok(
      pendingAnnouncements().some((entry) =>
        /Transaction refused — nothing was broadcast/.test(entry.message),
      ),
      "the refusal reaches the announcer rather than failing silently",
    );
  });
});

// ── installPolicy ───────────────────────────────────────────────────────────

describe("installPolicy", () => {
  test("an invalid draft returns typed, field-scoped issues and never touches the network", async () => {
    const server = new FakeServer();
    const { signer, calls } = recordingSigner();
    const draft: PolicyDraft = { ...EMPTY_DRAFT, perTxCap: "12.5" };
    assert.ok(EMPTY_DRAFT.perTxCap === "", "the empty draft is the baseline");
    const result = await installPolicy({
      server: serverOf(server),
      signer,
      guard: GUARD,
      draft,
    });
    assert.equal(result.kind, "invalid");
    if (result.kind !== "invalid") return;
    assert.ok(result.issues.length >= 1);
    assert.ok(
      result.issues.some((issue) => issue.startsWith("perTxCap: ")),
      "the issue names the field the operator must fix",
    );
    assert.equal(server.calls.getAccount, 0, "no read before the draft validates");
    assert.equal(calls.signTransaction, 0);
  });
});

// ── submitOperation ─────────────────────────────────────────────────────────

describe("submitOperation", () => {
  function operation(): xdr.Operation {
    return Operation.createCustomContract({
      address: Address.fromString(SOURCE),
      wasmHash: new Uint8Array(32),
      salt: new Uint8Array(32),
      constructorArgs: [],
    });
  }

  test("an unreachable account is a discovery refusal with no prepare and no broadcast", async () => {
    clearAnnouncements();
    const server = new FakeServer({ account: { fail: true } });
    const { signer, calls } = recordingSigner();
    const result = await submitOperation({
      server: serverOf(server),
      signer,
      operation: operation(),
    });
    assert.equal(result.kind, "refused");
    if (result.kind !== "refused") return;
    assert.equal(result.stage, "discovery");
    assert.match(result.detail, /could not load account/);
    assert.deepEqual(result.diagnosticEvents, []);
    assert.equal(server.calls.prepareTransaction, 0);
    assert.equal(server.calls.sendTransaction, 0);
    assert.equal(calls.signTransaction, 0);
  });

  test("a failed prepare is an enforcement refusal that passes the RPC error through", async () => {
    clearAnnouncements();
    const server = new FakeServer({ prepare: { message: "Error(Auth, InvalidAction)" } });
    const { signer, calls } = recordingSigner();
    const result = await submitOperation({
      server: serverOf(server),
      signer,
      operation: operation(),
    });
    assert.equal(result.kind, "refused");
    if (result.kind !== "refused") return;
    assert.equal(result.stage, "enforcement");
    assert.match(result.detail, /Error\(Auth, InvalidAction\)/);
    assert.equal(server.calls.prepareTransaction, 1);
    assert.equal(server.calls.sendTransaction, 0);
    assert.equal(calls.signTransaction, 0, "a refused simulation never reaches the wallet");
  });
});

// ── artifactCodePresent ─────────────────────────────────────────────────────

describe("artifactCodePresent", () => {
  test("a live code entry reads as present", async () => {
    const server = new FakeServer({ ledgerEntries: { entries: [{ key: "code" }] } });
    const result = await artifactCodePresent(serverOf(server), PHASE1_ARTIFACT.wasmHash);
    assert.deepEqual(result, { ok: true, value: true });
    assert.equal(server.calls.getLedgerEntries, 1);
  });

  test("an empty ledger-entry response reads as absent rather than as an error", async () => {
    const server = new FakeServer({ ledgerEntries: { entries: [] } });
    const result = await artifactCodePresent(serverOf(server), PHASE1_ARTIFACT.wasmHash);
    assert.deepEqual(result, { ok: true, value: false });
  });

  test("a throwing RPC becomes a typed read error, not an exception", async () => {
    const server = new FakeServer({ ledgerEntries: { fail: true } });
    const result = await artifactCodePresent(serverOf(server), PHASE1_ARTIFACT.wasmHash);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /rpc unavailable/);
  });

  test("a hash that is not valid hex is a typed read error", async () => {
    const server = new FakeServer({ ledgerEntries: { entries: [] } });
    const result = await artifactCodePresent(serverOf(server), "zzz");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /odd-length hex/);
    assert.equal(server.calls.getLedgerEntries, 0, "an undecodable hash is never sent to the RPC");
  });
});

// ── freeze / unfreeze / revoke delegation ───────────────────────────────────

describe("freezeGuard, unfreezeGuard and revokePolicy keep the typed refusal path", () => {
  for (const [name, call] of [
    ["freezeGuard", freezeGuard],
    ["unfreezeGuard", unfreezeGuard],
    ["revokePolicy", revokePolicy],
  ] as const) {
    test(`${name} reports an unreachable account as a refused result`, async () => {
      clearAnnouncements();
      const server = new FakeServer({ account: { fail: true } });
      const { signer, calls } = recordingSigner();
      const result = await call({ server: serverOf(server), signer, guard: GUARD });
      assert.equal(result.kind, "refused");
      if (result.kind !== "refused") return;
      assert.equal(result.stage, "discovery");
      assert.match(result.detail, /could not load account/);
      assert.equal(calls.signTransaction, 0);
      assert.equal(server.calls.sendTransaction, 0);
    });
  }

  test("two guards do not share a result object", async () => {
    const server = new FakeServer({ account: { fail: true } });
    const { signer } = recordingSigner();
    const a = await freezeGuard({ server: serverOf(server), signer, guard: GUARD });
    const b = await freezeGuard({ server: serverOf(server), signer, guard: OTHER });
    assert.notEqual(a, b);
    if (a.kind !== "refused" || b.kind !== "refused") return;
    assert.match(a.detail, new RegExp(SOURCE));
    assert.deepEqual(a.diagnosticEvents, []);
  });
});
