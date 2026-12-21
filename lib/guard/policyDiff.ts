import type { PolicyConfig } from "stellar-agent-guard-sdk";

/**
 * Compares two policy profiles side-by-side without applying either and without RPC writes.
 *
 * Guarantees:
 * - Pure computation with zero side effects or RPC mutations.
 * - Highlights differences between fields.
 * - Prominently flags network mismatches when profiles target different networks (e.g. Testnet vs Mainnet).
 *
 * @param profileA - The baseline profile (left side).
 * @param profileB - The incoming profile to compare against (right side).
 * @returns A {@link PolicyProfileComparison} object containing diff details and mismatch status.
 */
export function comparePolicyProfiles(
  profileA: PolicyProfile,
  profileB: PolicyProfile
): PolicyProfileComparison {
  const diff = computePolicyDiff(profileA.config, profileB.config);
  const changedEntries = diff.entries.filter(
    (entry) => entry.status !== "unchanged",
  );

  const netA = profileA.network?.trim() || "";
  const netB = profileB.network?.trim() || "";
  const networkMismatch = Boolean(
    netA && netB && netA.toLowerCase() !== netB.toLowerCase(),
  );

  let networkMismatchWarning: string | undefined;
  if (networkMismatch) {
    networkMismatchWarning = `Network mismatch detected: "${profileA.name}" targets ${netA}, while "${profileB.name}" targets ${netB}. Token and contract addresses are network-specific and cannot be safely transferred between distinct networks.`;
  }

  return {
    left: profileA,
    right: profileB,
    diff,
    networkMismatch,
    ...(networkMismatchWarning !== undefined ? { networkMismatchWarning } : {}),
    hasChanges: changedEntries.length > 0,
    changeCount: changedEntries.length,
  };
}

/**
 * Compares two policy profiles side-by-side without applying either and without RPC writes.
 *
 * Guarantees:
 * - Pure computation with zero side effects or RPC mutations.
 * - Highlights differences between fields.
 * - Prominently flags network mismatches when profiles target different networks (e.g. Testnet vs Mainnet).
 *
 * @param profileA - The baseline profile (left side).
 * @param profileB - The incoming profile to compare against (right side).
 * @returns A {@link PolicyProfileComparison} object containing diff details and mismatch status.
 */
export function comparePolicyProfiles(
  profileA: PolicyProfile,
  profileB: PolicyProfile
): PolicyProfileComparison {
  const diff = computePolicyDiff(profileA.config, profileB.config);
  const changedEntries = diff.entries.filter(
    (entry) => entry.status !== "unchanged",
  );

  const netA = profileA.network?.trim() || "";
  const netB = profileB.network?.trim() || "";
  const networkMismatch = Boolean(
    netA && netB && netA.toLowerCase() !== netB.toLowerCase(),
  );

  let networkMismatchWarning: string | undefined;
  if (networkMismatch) {
    networkMismatchWarning = `Network mismatch detected: "${profileA.name}" targets ${netA}, while "${profileB.name}" targets ${netB}. Token and contract addresses are network-specific and cannot be safely transferred between distinct networks.`;
  }

  return {
    left: profileA,
    right: profileB,
    diff,
    networkMismatch,
    ...(networkMismatchWarning !== undefined ? { networkMismatchWarning } : {}),
    hasChanges: changedEntries.length > 0,
    changeCount: changedEntries.length,
  };
}
export interface DiffEntry {
  field: keyof PolicyConfig;
  oldValue: any;
  newValue: any;
  status: "added" | "removed" | "modified" | "unchanged";
}

export interface PolicyDiff {
  entries: DiffEntry[];
  warnings: string[];
}

/**
 * Serializes a value for diffing by converting any bigint to its string representation.
 *
 * @param _k - The object key being inspected.
 * @param v - The value to serialize.
 * @returns The converted string for bigints or the original value.
 */
function diffReplacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

/**
 * Compares two values for equality under policy diff serialization rules.
 *
 * @param oldVal - The previous value.
 * @param newVal - The new value.
 * @returns True if both values serialize identically, false otherwise.
 */
function areValuesEqual(oldVal: unknown, newVal: unknown): boolean {
  return JSON.stringify(oldVal, diffReplacer) === JSON.stringify(newVal, diffReplacer);
}

/**
 * Evaluates policy configuration changes and collects any critical safety warnings.
 *
 * @param oldConfig - The existing policy configuration, or null if initializing fresh.
 * @param newConfig - The incoming policy configuration to compare against.
 * @returns A {@link PolicyDiff} detailing field-by-field differences and warnings.
 */
export function computePolicyDiff(
  oldConfig: PolicyConfig | null,
  newConfig: PolicyConfig
): PolicyDiff {
  const warnings: string[] = [];

  if (!oldConfig) {
    const entries: DiffEntry[] = Object.keys(newConfig).map((k) => ({
      field: k as keyof PolicyConfig,
      oldValue: undefined,
      newValue: (newConfig as unknown as Record<string, unknown>)[k],
      status: "added",
    }));
    return { entries, warnings };
  }

  const entries: DiffEntry[] = (
    Object.keys(newConfig) as Array<keyof PolicyConfig>
  ).map((key) => {
    const oldVal = oldConfig[key];
    const newVal = newConfig[key];
    const status: DiffEntry["status"] = areValuesEqual(oldVal, newVal)
      ? "unchanged"
      : "modified";

    return {
      field: key,
      oldValue: oldVal,
      newValue: newVal,
      status,
    };
  });

  if (
    newConfig.window_cap > 0n &&
    oldConfig.window_cap > 0n &&
    newConfig.window_cap < oldConfig.window_cap
  ) {
    warnings.push("New policy lowers the rolling-window cap.");
  }

  if (
    newConfig.dms_grace_secs > 0n &&
    oldConfig.dms_grace_secs > 0n &&
    newConfig.dms_grace_secs < oldConfig.dms_grace_secs
  ) {
    warnings.push("New policy shortens the dead-man switch grace period.");
  }

  return { entries, warnings };
}

/**
 * A named policy configuration profile bundled with optional network and guard context.
 */
export interface PolicyProfile {
  name: string;
  network?: string;
  guard?: string;
  config: PolicyConfig;
  description?: string;
}

/**
 * Side-by-side comparison result between two policy profiles.
 */
export interface PolicyProfileComparison {
  left: PolicyProfile;
  right: PolicyProfile;
  diff: PolicyDiff;
  networkMismatch: boolean;
  networkMismatchWarning?: string | undefined;
  hasChanges: boolean;
  changeCount: number;
}

