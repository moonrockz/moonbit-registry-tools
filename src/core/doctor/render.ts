/**
 * Text, quiet, and JSON renderers for DoctorReport.
 * Mirrors the clean section/symbol/hint/summary format of proton_cli doctor.
 */

import { type DoctorReport, sectionStatus, statusSymbol } from "./types.ts";

export function renderDoctorText(report: DoctorReport): string {
  const lines: string[] = [];

  for (let i = 0; i < report.sections.length; i++) {
    const section = report.sections[i];
    if (i > 0) lines.push("");
    lines.push(`${statusSymbol(sectionStatus(section))} ${section.title}`);
    for (const check of section.checks) {
      lines.push(`  ${statusSymbol(check.status)} ${check.text}`);
      if (check.hint) {
        lines.push(`    hint: ${check.hint}`);
      }
      if (check.fix) {
        lines.push(`    fix: ${check.fix.title}`);
      }
    }
  }

  if (report.fixesApplied && report.fixesApplied.length > 0) {
    lines.push("");
    lines.push("Applied fixes:");
    for (const fix of report.fixesApplied) {
      lines.push(`  ${fix.applied ? "✓" : "✗"} [${fix.id}] ${fix.message}`);
    }
  }

  const s = report.summary;
  lines.push("");
  const fixNote = s.fixable > 0 ? `, ${s.fixable} fixable` : "";
  lines.push(`Summary: ${s.errors} errors, ${s.warnings} warnings, ${s.passed} passed${fixNote}`);
  return `${lines.join("\n")}\n`;
}

export function renderDoctorQuiet(report: DoctorReport): string {
  const lines: string[] = [];
  for (const section of report.sections) {
    for (const check of section.checks) {
      if (check.status === "error" || check.status === "warn") {
        lines.push(`${statusSymbol(check.status)} [${check.code}] ${check.text}`);
      }
    }
  }
  const s = report.summary;
  lines.push(`Summary: ${s.errors} errors, ${s.warnings} warnings`);
  return `${lines.join("\n")}\n`;
}

export function renderDoctorJson(report: DoctorReport): string {
  const payload = {
    schema_version: report.schemaVersion,
    summary: report.summary,
    sections: report.sections.map((section) => ({
      id: section.id,
      title: section.title,
      status: sectionStatus(section),
      checks: section.checks.map((check) => ({
        code: check.code,
        status: check.status,
        text: check.text,
        ...(check.hint ? { hint: check.hint } : {}),
        ...(check.fix
          ? {
              fix: {
                id: check.fix.id,
                title: check.fix.title,
                description: check.fix.description,
                safe_auto: check.fix.safeAuto,
              },
            }
          : {}),
      })),
    })),
    ...(report.fixesApplied ? { fixes_applied: report.fixesApplied } : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
