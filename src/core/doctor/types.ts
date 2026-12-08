/**
 * Core types and helpers for `moonbit-registry doctor`.
 *
 * Follows a structured section/line/code/hint model (similar to proton_cli doctor)
 * so text, JSON, quiet, and interactive Clack UI renderers share one report model.
 */

import type { FetchFn } from "../toolchain.ts";

export type DoctorStatus = "ok" | "warn" | "error" | "neutral";

export type DoctorSectionId = "client" | "registry" | "proxy" | "network";

/** Outcome of applying one fix */
export interface DoctorFixResult {
  applied: boolean;
  message: string;
}

/** An actionable remediation attached to a diagnostic check */
export interface DoctorFix {
  id: string;
  /** Short action label shown in interactive menus */
  title: string;
  /** Concrete summary of files/settings this fix modifies */
  description: string;
  /** Whether `--fix --yes` may run this without interactive confirmation */
  safeAuto: boolean;
  apply: () => Promise<DoctorFixResult>;
}

/** One diagnostic check result */
export interface DoctorCheck {
  /** Machine-readable code, e.g. `network.download.blocked_403` */
  code: string;
  status: DoctorStatus;
  /** Primary human-readable finding */
  text: string;
  /** Optional remediation guidance */
  hint?: string;
  /** Optional automated fix */
  fix?: DoctorFix;
}

/** A thematic group of checks */
export interface DoctorSection {
  id: DoctorSectionId;
  title: string;
  checks: DoctorCheck[];
}

export interface DoctorSummary {
  total: number;
  passed: number;
  warnings: number;
  errors: number;
  neutral: number;
  fixable: number;
}

export interface AppliedFixRecord {
  id: string;
  code: string;
  title: string;
  applied: boolean;
  message: string;
}

export interface DoctorReport {
  schemaVersion: 1;
  sections: DoctorSection[];
  summary: DoctorSummary;
  fixesApplied?: AppliedFixRecord[];
}

/** Synchronous command runner (injectable for tests) */
export type SpawnSyncFn = (
  cmd: string[],
  options?: { cwd?: string; env?: Record<string, string | undefined> },
) => { exitCode: number; stdout: string; stderr: string };

/** Environment dependencies injected into doctor collectors */
export interface DoctorEnv {
  cwd: string;
  /** Explicit registry directory from `--dir`; when unset, searches upward */
  registryDir?: string;
  env: Record<string, string | undefined>;
  platform: string;
  homeDir: string;
  fetch: FetchFn;
  spawnSync: SpawnSyncFn;
  which: (cmd: string) => string | null;
  findGitHttpBackend: (customPath?: string) => string | null;
  /** Skip live network probes */
  offline: boolean;
  /** Timeout per network probe in milliseconds */
  networkTimeoutMs: number;
}

/** Symbol matching proton_cli doctor conventions */
export function statusSymbol(status: DoctorStatus): string {
  switch (status) {
    case "ok":
      return "✓";
    case "warn":
      return "!";
    case "error":
      return "✗";
    case "neutral":
      return "-";
  }
}

/** Worst status among a section's checks */
export function sectionStatus(section: DoctorSection): DoctorStatus {
  if (section.checks.some((c) => c.status === "error")) return "error";
  if (section.checks.some((c) => c.status === "warn")) return "warn";
  if (section.checks.some((c) => c.status === "ok")) return "ok";
  return "neutral";
}

/** Aggregate counts across all sections */
export function summarizeSections(sections: DoctorSection[]): DoctorSummary {
  const summary: DoctorSummary = {
    total: 0,
    passed: 0,
    warnings: 0,
    errors: 0,
    neutral: 0,
    fixable: 0,
  };
  for (const section of sections) {
    for (const check of section.checks) {
      summary.total++;
      if (check.status === "ok") summary.passed++;
      else if (check.status === "warn") summary.warnings++;
      else if (check.status === "error") summary.errors++;
      else summary.neutral++;
      if (check.fix) summary.fixable++;
    }
  }
  return summary;
}

/** Whether any section contains an error */
export function reportHasErrors(report: DoctorReport): boolean {
  return report.summary.errors > 0;
}

/** All checks across sections that attach an actionable fix */
export function collectFixableChecks(
  report: DoctorReport,
): Array<{ section: DoctorSection; check: DoctorCheck & { fix: DoctorFix } }> {
  const out: Array<{ section: DoctorSection; check: DoctorCheck & { fix: DoctorFix } }> = [];
  for (const section of report.sections) {
    for (const check of section.checks) {
      if (check.fix) {
        out.push({ section, check: check as DoctorCheck & { fix: DoctorFix } });
      }
    }
  }
  return out;
}
