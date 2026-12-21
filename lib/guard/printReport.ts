import type { GuardSnapshot } from "./guardOps.ts";
import { describePolicy, isDeadManFrozen } from "stellar-agent-guard-sdk";
import type { ReadResult, WasmIdentity } from "./chain.ts";
import type { InvokeResult } from "./submit.ts";
import { looksLikeContractAddress } from "./instance.ts";
import { redactDiagnostics } from "./inputSanitizer.ts";

/** One section of the printed report, with its own read provenance. */
export type AuditReportSectionKey = "status" | "policy" | "window" | "identity";

/**
 * What happened when the report tried to read a section.
 *
 * `empty` is a successful read that legitimately returned nothing (no policy
 * installed, no spend window yet). It is distinct from `failed`, which means the
 * report has no value and must say so rather than print a default.
 */
export type AuditReportSectionState = "read" | "empty" | "failed";

export interface AuditReportRead {
  key: AuditReportSectionKey;
  label: string;
  state: AuditReportSectionState;
  /** When the successful read returned; null when the read failed. */
  readAt: string | null;
  /** The failure reason, or a note for an empty read; null for a normal read. */
  detail: string | null;
}

export interface AuditReport {
  contractId: string;
  bytecodeHash: string;
  policyRules: string;
  allowlists: {
    /** null means the policy read failed — not "no assets are allowed". */
    assets: string[] | null;
    recipients: string[] | null;
    protocols: string[] | null;
    state: "read" | "failed";
  };
  adminKey: string;
  dmsStatus: string;
  network: string;
  networkPassphrase: string;
  /** When this report was compiled, in ISO-8601. */
  capturedAt: string;
  /** Per-section read outcomes and timestamps, so a reader can judge freshness. */
  reads: AuditReportRead[];
}

type SnapshotPolicy = Extract<GuardSnapshot["policy"], { ok: true }>["value"];
type SnapshotStatus = Extract<GuardSnapshot["status"], { ok: true }>["value"];

/**
 * Describe one section read for the report's provenance list.
 *
 * @param label - Human-readable section name.
 * @param key - Stable section key.
 * @param result - The section's read result.
 * @param fallbackReadAt - Batch timestamp used when the read has none of its own.
 * @param empty - Whether a successful read legitimately returned nothing.
 * @returns The provenance entry, with failures redacted and untimestamped.
 */
function sectionRead(
  label: string,
  key: AuditReportSectionKey,
  result: { ok: true; readAt?: string } | { ok: false; error: string },
  fallbackReadAt: string,
  empty = false,
): AuditReportRead {
  if (!result.ok) {
    return { key, label, state: "failed", readAt: null, detail: redactDiagnostics(result.error) };
  }
  return {
    key,
    label,
    state: empty ? "empty" : "read",
    readAt: result.readAt ?? fallbackReadAt,
    detail: empty ? "The read succeeded and returned no entry." : null,
  };
}

/**
 * Provenance for every section of a snapshot, in report order.
 *
 * @param snapshot - The guard snapshot the report is compiled from.
 * @returns One entry per section: status, policy, window, identity.
 */
function reportReads(snapshot: GuardSnapshot): AuditReportRead[] {
  const at = snapshot.fetchedAt;
  return [
    sectionRead("Contract status()", "status", snapshot.status, at),
    sectionRead(
      "Installed policy()",
      "policy",
      snapshot.policy,
      at,
      snapshot.policy.ok && snapshot.policy.value === null,
    ),
    sectionRead(
      "Rolling spend window",
      "window",
      snapshot.window,
      at,
      snapshot.window.ok && snapshot.window.value === null,
    ),
    sectionRead("WASM bytecode identity", "identity", snapshot.identity, at),
  ];
}

/**
 * The report's allowlist view of a policy read.
 *
 * A failed read yields `null` lists — never empty ones, which would claim
 * nothing is allowed — while a successful read with no policy yields empty
 * lists, because default-deny really does allow nothing.
 *
 * @param snapshot - The guard snapshot the report is compiled from.
 * @param policy - The installed policy, or `null` when none is installed / read failed.
 * @returns Asset, recipient and protocol allowlists plus the read state.
 */
function allowlistsFor(snapshot: GuardSnapshot, policy: SnapshotPolicy): AuditReport["allowlists"] {
  if (!snapshot.policy.ok) {
    return { assets: null, recipients: null, protocols: null, state: "failed" };
  }
  if (!policy) {
    return { assets: [], recipients: [], protocols: [], state: "read" };
  }
  return {
    assets: policy.assets,
    recipients: policy.allow_any_recipient ? ["* (Any)"] : policy.recipients,
    protocols: policy.protocols.map(
      (protocol) =>
        `${protocol.contract} ${protocol.fns ? `(${protocol.fns.join(", ")})` : "(Any)"}`,
    ),
    state: "read",
  };
}

/**
 * Dead-man-switch status word for a status read.
 *
 * @param status - The guard status, or `null` when unavailable.
 * @returns `"FIRED"`, `"EXPIRED"`, `"OK"`, or `"UNKNOWN"` without a status.
 */
function dmsStatusFor(status: SnapshotStatus | null): IncidentSummary["dmsStatus"] {
  if (!status) return "UNKNOWN";
  if (isDeadManFrozen(status)) return "FIRED";
  return status.heartbeat_expired ? "EXPIRED" : "OK";
}

/**
 * Compile the printable audit report for one guard snapshot.
 *
 * Every section states its own provenance: a failed read is reported as
 * unavailable, never replaced with a default that looks like a live value.
 *
 * @param snapshot - The guard snapshot to report on.
 * @param networkName - Human-readable network name.
 * @param adminKey - The admin address shown on the report.
 * @param options - Optional network passphrase and capture timestamp override.
 * @returns The compiled report, ready to render or print.
 */
export function compilePrintReport(
  snapshot: GuardSnapshot,
  networkName: string,
  adminKey: string,
  options: { networkPassphrase?: string; capturedAt?: string } = {},
): AuditReport {
  const policy = snapshot.policy.ok ? snapshot.policy.value : null;
  const status = snapshot.status.ok ? snapshot.status.value : null;
  const identity = snapshot.identity.ok ? snapshot.identity.value : null;

  return {
    contractId: snapshot.guard,
    bytecodeHash: snapshot.identity.ok
      ? (identity?.reportedWasmHash ?? "Not reported by the ledger")
      : "Unavailable — the WASM identity read failed",
    policyRules: !snapshot.policy.ok
      ? "Unavailable — the policy read failed"
      : policy
        ? describePolicy(policy)
        : "No policy installed (default-deny)",
    allowlists: allowlistsFor(snapshot, policy),
    adminKey,
    dmsStatus: snapshot.status.ok ? dmsStatusFor(status) : "Unavailable — the status read failed",
    network: networkName,
    networkPassphrase: options.networkPassphrase ?? "",
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    reads: reportReads(snapshot),
  };
}

// ── Incident handoff summary (#321) ────────────────────────────────────────

/**
 * A safe snapshot for incident handoff that excludes sensitive data.
 *
 * This deliberately omits private keys, wallet sessions, signed envelopes, and
 * any other credential material. It is labelled as client-generated to clarify
 * it is not an audit record or chain proof.
 */
export interface IncidentSummary {
  label: string;
  captureTime: string;
  network: string;
  guardAddress: string;
  freezeStatus: "frozen" | "clear" | "unknown";
  dmsStatus: "FIRED" | "EXPIRED" | "OK" | "UNKNOWN";
  lastRead: string | null;
  txHash?: string;
  policyInstalled: boolean;
  readErrors: string[];
}

/**
 * Compile the incident handoff summary for a snapshot (or its absence).
 *
 * @param snapshot - The latest guard snapshot, or `null` when no read succeeded.
 * @param networkName - Human-readable network name.
 * @param options - Optional transaction hash and read-freshness overrides.
 * @returns The summary, containing no credential material.
 */
export function compileIncidentSummary(
  snapshot: GuardSnapshot | null,
  networkName: string,
  options?: {
    txHash?: string;
    lastReadError?: string;
    lastSuccessfulRead?: string;
  },
): IncidentSummary {
  const status = snapshot?.status.ok ? snapshot.status.value : null;
  const policy = snapshot?.policy.ok ? snapshot.policy.value : null;
  const errors: string[] = [];

  if (!snapshot) {
    errors.push(options?.lastReadError ?? "Snapshot unavailable");
  } else if (!snapshot.status.ok) {
    errors.push(`Status read failed: ${snapshot.status.error}`);
  }

  const result: IncidentSummary = {
    label: "CLIENT-GENERATED SNAPSHOT — Not an audit record",
    captureTime: new Date().toISOString(),
    network: networkName,
    guardAddress: snapshot?.guard ?? "Unknown",
    freezeStatus: status ? (status.admin_frozen ? "frozen" : "clear") : "unknown",
    dmsStatus: dmsStatusFor(status),
    lastRead: options?.lastSuccessfulRead ?? (snapshot ? new Date().toISOString() : null),
    policyInstalled: !!policy,
    readErrors: errors,
  };

  if (options?.txHash) {
    result.txHash = options.txHash;
  }

  return result;
}

/**
 * Render an incident summary as plain text for pasting into a handoff.
 *
 * @param summary - The compiled incident summary.
 * @returns The multi-line text form, ending with the exclusion note.
 */
export function formatIncidentSummary(summary: IncidentSummary): string {
  const lines: string[] = [
    `=== ${summary.label} ===`,
    "",
    `Capture Time: ${summary.captureTime}`,
    `Network: ${summary.network}`,
    `Guard Address: ${summary.guardAddress}`,
    `Freeze Status: ${summary.freezeStatus.toUpperCase()}`,
    `DMS Status: ${summary.dmsStatus}`,
    `Last Read: ${summary.lastRead ?? "N/A"}`,
    `Policy Installed: ${summary.policyInstalled ? "Yes" : "No"}`,
  ];

  if (summary.txHash) {
    lines.push(`Transaction Hash: ${summary.txHash}`);
  }

  if (summary.readErrors.length > 0) {
    lines.push("");
    lines.push("Read Errors:");
    for (const error of summary.readErrors) {
      lines.push(`  - ${error}`);
    }
  }

  lines.push("");
  lines.push("Note: This snapshot excludes private keys, wallet sessions, and signed envelopes.");

  return lines.join("\n");
}

// ── Deployment verification receipt (#396, #397) ───────────────────────────

/**
 * A handoff record for one browser deploy.
 *
 * This is deliberately *not* a signed credential and *not* a proof of chain
 * state. It is the console's own account of what it asked the chain to do and
 * what it then read back, generated in the browser that did the signing. Two
 * rules make it safe to paste into a support channel:
 *
 *   1. It is built from an explicit whitelist of fields. Secret keys, signed
 *      envelopes, wallet providers and every other session detail have no field
 *      to travel in, so they cannot leak by accident. Each transaction is
 *      re-shaped from `InvokeResult` rather than spread, because an exported
 *      envelope carries its XDR.
 *   2. `verified` is true only when the post-deploy read actually succeeded and
 *      its bytes matched the pin. A refused deploy, a failed read, or a read
 *      that never happened yields `failed`/`unavailable`, never a success claim.
 */

/** The receipt format's own version, so a shared file can be read later. */
export const DEPLOYMENT_RECEIPT_SCHEMA_VERSION = 1;

/** The line every shared receipt carries, in the record itself. */
export const DEPLOYMENT_RECEIPT_DISCLAIMER =
  "Client-generated record from the Stellar Agent Guard dashboard. It is not a signed credential, not a substitute for chain data, and proves nothing on its own: re-read the contract from the network before relying on it.";

/** Where a verification check landed. `unavailable` never means "fine". */
export type ReceiptCheckStatus = "verified" | "failed" | "unavailable";

export type ReceiptCheckId =
  | "predicted-address"
  | "contract-created"
  | "live-read"
  | "artifact-hash"
  | "artifact-length"
  | "ledger-hash";

export interface DeploymentReceiptCheck {
  id: ReceiptCheckId;
  label: string;
  status: ReceiptCheckStatus;
  /** A sentence an operator can read without the console in front of them. */
  detail: string;
}

export type ReceiptTransactionOutcome = InvokeResult["kind"];

export interface DeploymentReceiptTransaction {
  /** The operation's label as the deploy flow wrote it. */
  operation: string;
  outcome: ReceiptTransactionOutcome;
  /** The hash the network accepted, or null when nothing was broadcast. */
  hash: string | null;
  ledger: number | null;
  /** Why it did not land, or the exported-envelope note. Never an envelope. */
  detail: string | null;
}

export interface DeploymentReceiptInput {
  network: { name: string; passphrase: string };
  /** The address computed locally before the wallet was asked to sign. */
  predictedAddress: string;
  /** The address the deploy targeted; null when nothing was created. */
  deployedAddress: string | null;
  /** The artifact this build is pinned to, in hash and byte length. */
  pinned: { hash: string; bytes: number };
  /**
   * The post-deploy read of the new instance. `null` means the flow never got
   * that far; `{ ok: false }` means it tried and the read failed. Both are
   * recorded explicitly rather than collapsed into the generic failure.
   */
  read: ReadResult<WasmIdentity> | null;
  /** The deploy's recorded steps, in order. Only their summary is kept. */
  steps: ReadonlyArray<{ label: string; result: InvokeResult }>;
  /** Injected clock for deterministic tests; defaults to now. */
  capturedAt?: string;
}

export interface DeploymentReceipt {
  kind: "stellar-agent-guard.deployment-receipt";
  schemaVersion: number;
  generator: { name: "stellar-agent-guard-dashboard"; provenance: "client-generated" };
  disclaimer: string;
  capturedAt: string;
  network: { name: string; passphrase: string };
  addresses: { predicted: string; deployed: string | null };
  artifact: {
    pinnedHash: string;
    pinnedBytes: number;
    observedSha256: string | null;
    observedBytes: number | null;
    reportedWasmHash: string | null;
  };
  verification: {
    status: ReceiptCheckStatus;
    /** True only when the live read succeeded and matched the pin. */
    verified: boolean;
    summary: string;
    checks: DeploymentReceiptCheck[];
  };
  transactions: DeploymentReceiptTransaction[];
}

/** The prefix of the deploy flow's create step, as `deployGuard` labels it. */
const CREATE_STEP_PREFIX = "create_custom_contract";

/**
 * Re-shape one submit result into the receipt's transaction reference.
 *
 * Written as an exhaustive switch over a freshly built object on purpose: an
 * `exported` result carries the unsigned XDR and a `failed` one carries raw
 * diagnostic material, and neither belongs in a record meant for sharing.
 */
function receiptTransaction(label: string, result: InvokeResult): DeploymentReceiptTransaction {
  switch (result.kind) {
    case "submitted":
      return {
        operation: label,
        outcome: "submitted",
        hash: result.hash,
        ledger: result.ledger,
        detail: null,
      };
    case "failed":
      return {
        operation: label,
        outcome: "failed",
        hash: result.hash,
        ledger: null,
        detail: result.detail ? redactDiagnostics(result.detail) : result.detail,
      };
    case "ambiguous":
      return {
        operation: label,
        outcome: "ambiguous",
        hash: result.hash,
        ledger: null,
        detail: result.detail ? redactDiagnostics(result.detail) : result.detail,
      };
    case "refused":
      return {
        operation: label,
        outcome: "refused",
        hash: null,
        ledger: null,
        detail: redactDiagnostics(`${result.stage}: ${result.detail}`),
      };
    case "cancelled":
      return {
        operation: label,
        outcome: "cancelled",
        hash: null,
        ledger: null,
        detail: redactDiagnostics(result.detail),
      };
    case "exported":
      return {
        operation: label,
        outcome: "exported",
        hash: null,
        ledger: null,
        detail: redactDiagnostics(
          result.detail ?? "an unsigned transaction was exported; nothing was broadcast",
        ),
      };
  }
}

/**
 * Build one verification check entry.
 *
 * @param id - Stable check id.
 * @param label - Human-readable check name.
 * @param status - Where the check landed.
 * @param detail - Operator-readable explanation.
 * @returns The check entry.
 */
function check(
  id: ReceiptCheckId,
  label: string,
  status: ReceiptCheckStatus,
  detail: string,
): DeploymentReceiptCheck {
  return { id, label, status, detail };
}

/**
 * The identity a live read observed, if it succeeded.
 *
 * @param read - The post-deploy read, or `null` when it never happened.
 * @returns The observed identity, or `null` for a missing/failed read.
 */
function observed(read: ReadResult<WasmIdentity> | null): WasmIdentity | null {
  return read !== null && read.ok ? read.value : null;
}

/**
 * Check: was a plausible contract address predicted before signing?
 *
 * @param predictedAddress - The locally computed address.
 * @returns The predicted-address check.
 */
function predictedAddressCheck(predictedAddress: string): DeploymentReceiptCheck {
  return looksLikeContractAddress(predictedAddress)
    ? check(
        "predicted-address",
        "Predicted address",
        "verified",
        `The address was computed from the deployer and salt before signing: ${predictedAddress}.`,
      )
    : check(
        "predicted-address",
        "Predicted address",
        "unavailable",
        "No valid contract address was predicted, so the deploy could not have targeted one.",
      );
}

/**
 * Check: what did the create transaction do?
 *
 * Only a submitted create verifies; exported, ambiguous and cancelled creates
 * are `unavailable` (nothing proven on chain), while refused/rejected creates
 * are `failed`.
 *
 * @param createStep - The deploy's create step, if it was recorded.
 * @returns The contract-created check.
 */
function createTransactionCheck(
  createStep: DeploymentReceiptInput["steps"][number] | undefined,
): DeploymentReceiptCheck {
  if (!createStep) {
    return check(
      "contract-created",
      "Create transaction",
      "unavailable",
      "No create transaction was recorded; the deploy did not reach the chain.",
    );
  }
  const result = createStep.result;
  switch (result.kind) {
    case "submitted":
      return check(
        "contract-created",
        "Create transaction",
        "verified",
        `The network accepted the create transaction ${result.hash}${
          result.ledger === null ? "" : ` in ledger ${result.ledger}`
        }.`,
      );
    case "exported":
      return check(
        "contract-created",
        "Create transaction",
        "unavailable",
        "The create transaction was exported unsigned; nothing was broadcast.",
      );
    case "ambiguous":
      return check(
        "contract-created",
        "Create transaction",
        "unavailable",
        redactDiagnostics(
          `The create transaction was broadcast and the network never reported an outcome, ` +
            `so whether it landed is unknown: ${result.detail}`,
        ),
      );
    case "cancelled":
      return check(
        "contract-created",
        "Create transaction",
        "unavailable",
        "The create signature was declined in the wallet; nothing was broadcast.",
      );
    case "refused":
      return check(
        "contract-created",
        "Create transaction",
        "failed",
        redactDiagnostics(
          `The create transaction was refused before broadcast (${result.stage}): ${result.detail}`,
        ),
      );
    case "failed":
      return check(
        "contract-created",
        "Create transaction",
        "failed",
        redactDiagnostics(`The create transaction was broadcast and rejected: ${result.detail}`),
      );
  }
}

/**
 * Check: was the deployed instance read back live?
 *
 * @param input - The receipt input carrying the read and addresses.
 * @returns The live-read check.
 */
function liveReadCheck(input: DeploymentReceiptInput): DeploymentReceiptCheck {
  if (input.read === null) {
    return check(
      "live-read",
      "Post-deploy read",
      "unavailable",
      "The deployed instance was never read back, so nothing about its bytecode is claimed.",
    );
  }
  if (input.read.ok) {
    return check(
      "live-read",
      "Post-deploy read",
      "verified",
      `The instance at ${input.deployedAddress ?? input.predictedAddress} was read live and returned its identity.`,
    );
  }
  return check(
    "live-read",
    "Post-deploy read",
    "failed",
    redactDiagnostics(`Reading the deployed instance failed: ${input.read.error}`),
  );
}

/**
 * Checks comparing the live-read identity against the pinned artifact.
 *
 * Without a live identity every comparison is `unavailable`, never a pass.
 *
 * @param identity - The observed WASM identity, or `null` without a live read.
 * @param pinned - The pinned artifact hash and byte length.
 * @returns The artifact-hash, artifact-length and ledger-hash checks, in order.
 */
function artifactChecks(
  identity: WasmIdentity | null,
  pinned: DeploymentReceiptInput["pinned"],
): DeploymentReceiptCheck[] {
  if (identity === null) {
    return [
      check(
        "artifact-hash",
        "Artifact hash",
        "unavailable",
        "There is no live bytecode hash to compare with the pin.",
      ),
      check(
        "artifact-length",
        "Artifact length",
        "unavailable",
        "There is no live byte length to compare with the pin.",
      ),
      check(
        "ledger-hash",
        "Ledger-declared hash",
        "unavailable",
        "The instance's declared WASM hash was not read.",
      ),
    ];
  }
  return [
    identity.fetchedSha256 === pinned.hash
      ? check(
          "artifact-hash",
          "Artifact hash",
          "verified",
          `The fetched bytecode hashes to the pinned ${pinned.hash}.`,
        )
      : check(
          "artifact-hash",
          "Artifact hash",
          "failed",
          `The fetched bytecode hashes to ${identity.fetchedSha256}, not the pinned ${pinned.hash}.`,
        ),
    identity.bytes === pinned.bytes
      ? check(
          "artifact-length",
          "Artifact length",
          "verified",
          `The fetched bytecode is ${identity.bytes} bytes, matching the pin.`,
        )
      : check(
          "artifact-length",
          "Artifact length",
          "failed",
          `The fetched bytecode is ${identity.bytes} bytes, not the pinned ${pinned.bytes}.`,
        ),
    identity.reportedWasmHash === pinned.hash
      ? check(
          "ledger-hash",
          "Ledger-declared hash",
          "verified",
          "The ledger declares the same WASM hash this build pins.",
        )
      : identity.reportedWasmHash === null
        ? check(
            "ledger-hash",
            "Ledger-declared hash",
            "unavailable",
            "The instance did not report a WASM hash, so this check could not be made.",
          )
        : check(
            "ledger-hash",
            "Ledger-declared hash",
            "failed",
            `The ledger declares ${identity.reportedWasmHash}, not the pinned ${pinned.hash}.`,
          ),
  ];
}

/**
 * Derive the overall verification outcome from the checks and the live read.
 *
 * The live read alone decides: without a successful read matching the pin by
 * hash and length, `verified` stays false even when every transaction was
 * submitted.
 *
 * @param input - The receipt input carrying the read.
 * @param checks - The compiled verification checks.
 * @returns The overall status and its operator-readable summary.
 */
function verificationOutcome(
  input: DeploymentReceiptInput,
  checks: DeploymentReceiptCheck[],
): { status: ReceiptCheckStatus; summary: string } {
  const byId = (id: ReceiptCheckId) => checks.find((entry) => entry.id === id);
  if (input.read === null) {
    const status = byId("contract-created")?.status === "failed" ? "failed" : "unavailable";
    return {
      status,
      summary:
        status === "failed"
          ? "The deploy did not complete, and the new instance was never read, so no verification is claimed."
          : "The deploy stopped before the post-deploy read, so no verification is claimed.",
    };
  }
  if (!input.read.ok) {
    return {
      status: "unavailable",
      summary: "The post-deploy read failed, so no verification is claimed.",
    };
  }
  if (
    byId("artifact-hash")?.status === "verified" &&
    byId("artifact-length")?.status === "verified"
  ) {
    return {
      status: "verified",
      summary:
        "A live read of the deployed instance matched the pinned artifact by hash and length.",
    };
  }
  return {
    status: "failed",
    summary: "A contract exists at the target address, but it does not match the pinned artifact.",
  };
}

/**
 * Compile the receipt from the deploy's own facts.
 *
 * The verification checks are independent so a shared record shows *which*
 * fact failed, not just that something did. The overall status is derived from
 * the live read alone: without a successful read, `verified` stays false even
 * when every transaction was submitted.
 *
 * @param input - The deploy facts: addresses, pin, live read and recorded steps.
 * @returns The deployment verification receipt.
 */
export function compileDeploymentReceipt(input: DeploymentReceiptInput): DeploymentReceipt {
  const identity = observed(input.read);
  const createStep = input.steps.find((step) => step.label.startsWith(CREATE_STEP_PREFIX));
  const checks = [
    predictedAddressCheck(input.predictedAddress),
    createTransactionCheck(createStep),
    liveReadCheck(input),
    ...artifactChecks(identity, input.pinned),
  ];
  const { status, summary } = verificationOutcome(input, checks);

  return {
    kind: "stellar-agent-guard.deployment-receipt",
    schemaVersion: DEPLOYMENT_RECEIPT_SCHEMA_VERSION,
    generator: { name: "stellar-agent-guard-dashboard", provenance: "client-generated" },
    disclaimer: DEPLOYMENT_RECEIPT_DISCLAIMER,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    network: { name: input.network.name, passphrase: input.network.passphrase },
    addresses: { predicted: input.predictedAddress, deployed: input.deployedAddress },
    artifact: {
      pinnedHash: input.pinned.hash,
      pinnedBytes: input.pinned.bytes,
      observedSha256: identity?.fetchedSha256 ?? null,
      observedBytes: identity?.bytes ?? null,
      reportedWasmHash: identity?.reportedWasmHash ?? null,
    },
    verification: { status, verified: status === "verified", summary, checks },
    transactions: input.steps.map((step) => receiptTransaction(step.label, step.result)),
  };
}

/**
 * The receipt as a shareable, human-diffable JSON document.
 *
 * @param receipt - The compiled deployment receipt.
 * @returns Pretty-printed JSON with a trailing newline.
 */
export function formatDeploymentReceipt(receipt: DeploymentReceipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

/**
 * A filename that identifies the network and address without a path separator.
 *
 * @param receipt - The compiled deployment receipt.
 * @returns `deployment-receipt-<network>-<address-prefix>-<day>.json`, sanitized.
 */
export function deploymentReceiptFilename(receipt: DeploymentReceipt): string {
  const address = receipt.addresses.deployed ?? receipt.addresses.predicted;
  const day = receipt.capturedAt.slice(0, 10);
  const safeNetwork = receipt.network.name.replace(/[^a-zA-Z0-9._-]/g, "-");
  const safeAddress = address.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "unknown";
  return `deployment-receipt-${safeNetwork}-${safeAddress}-${day}.json`;
}
