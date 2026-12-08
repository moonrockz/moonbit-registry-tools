/**
 * doctor command - Interactive diagnostics and guided fixes for MoonBit registries and proxies
 */

import * as p from "@clack/prompts";
import type { Command } from "commander";
import {
  type AppliedFixRecord,
  type DoctorCheck,
  type DoctorReport,
  type DoctorSection,
  collectFixableChecks,
  createDefaultDoctorEnv,
  renderDoctorJson,
  renderDoctorQuiet,
  renderDoctorText,
  reportHasErrors,
  runDoctor,
  sectionStatus,
  statusSymbol,
} from "../../core/doctor/index.ts";
import { setQuiet } from "../../utils/logger.ts";
import { handleError } from "../utils.ts";

interface DoctorCommandOptions {
  dir?: string;
  fix?: boolean;
  yes?: boolean;
  json?: boolean;
  offline?: boolean;
  interactive?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

function colorSymbol(status: DoctorCheck["status"]): string {
  const sym = statusSymbol(status);
  if (status === "ok") return `${ANSI.green}${sym}${ANSI.reset}`;
  if (status === "warn") return `${ANSI.yellow}${sym}${ANSI.reset}`;
  if (status === "error") return `${ANSI.red}${sym}${ANSI.reset}`;
  return `${ANSI.dim}${sym}${ANSI.reset}`;
}

function formatInteractiveSection(section: DoctorSection): string {
  const lines: string[] = [];
  for (const check of section.checks) {
    lines.push(`${colorSymbol(check.status)} ${check.text}`);
    if (check.hint) {
      lines.push(`  ${ANSI.dim}hint: ${check.hint}${ANSI.reset}`);
    }
    if (check.fix) {
      lines.push(`  ${ANSI.cyan}fix available: ${check.fix.title}${ANSI.reset}`);
    }
  }
  return lines.join("\n");
}

function printInteractiveSection(section: DoctorSection): void {
  const status = sectionStatus(section);
  const header = `${ANSI.bold}${section.title}${ANSI.reset}`;
  const body = formatInteractiveSection(section);
  const message = `${header}\n${body}`;

  if (status === "error") p.log.error(message);
  else if (status === "warn") p.log.warn(message);
  else if (status === "ok") p.log.success(message);
  else p.log.info(message);
}

async function applyFixesInteractive(
  fixables: ReturnType<typeof collectFixableChecks>,
  autoYes: boolean,
  preselectSafe: boolean,
): Promise<AppliedFixRecord[]> {
  let chosenIds: string[];

  if (autoYes) {
    chosenIds = fixables.filter(({ check }) => check.fix.safeAuto).map(({ check }) => check.fix.id);
    if (chosenIds.length === 0) {
      p.log.info(
        "No safe automatic fixes available; run interactively without --yes to review guided fixes.",
      );
      return [];
    }
  } else {
    const selected = await p.multiselect({
      message: "Select fixes to apply (space to toggle, enter to continue)",
      options: fixables.map(({ check }) => ({
        value: check.fix.id,
        label: check.fix.title,
        hint: check.fix.description,
      })),
      initialValues: preselectSafe
        ? fixables.filter(({ check }) => check.fix.safeAuto).map(({ check }) => check.fix.id)
        : [],
      required: false,
    });

    if (p.isCancel(selected)) {
      p.log.info("Skipped applying fixes.");
      return [];
    }
    chosenIds = selected as string[];
  }

  if (chosenIds.length === 0) return [];

  const chosen = fixables.filter(({ check }) => chosenIds.includes(check.fix.id));
  const applied: AppliedFixRecord[] = [];
  const spin = p.spinner();

  for (const { check } of chosen) {
    spin.start(`Applying: ${check.fix.title}`);
    try {
      const result = await check.fix.apply();
      spin.stop(result.message);
      applied.push({
        id: check.fix.id,
        code: check.code,
        title: check.fix.title,
        applied: result.applied,
        message: result.message,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      spin.stop(`Failed: ${message}`);
      applied.push({
        id: check.fix.id,
        code: check.code,
        title: check.fix.title,
        applied: false,
        message,
      });
    }
  }

  return applied;
}

async function runInteractiveDoctor(options: DoctorCommandOptions): Promise<DoctorReport> {
  p.intro(`${ANSI.bold}moonbit-registry doctor${ANSI.reset}`);

  const env = createDefaultDoctorEnv({
    registryDir: options.dir,
    offline: Boolean(options.offline),
  });

  const spin = p.spinner();
  let report = await runDoctor(env, {
    onSectionStart: (_id, title) => {
      spin.start(`Checking ${title}...`);
    },
    onSectionComplete: (section) => {
      spin.stop(`Checked ${section.title}`);
      printInteractiveSection(section);
    },
  });

  const fixables = collectFixableChecks(report);
  let fixesApplied: AppliedFixRecord[] = [];

  if (fixables.length > 0) {
    const shouldPrompt =
      Boolean(options.fix) ||
      Boolean(options.yes) ||
      report.summary.errors > 0 ||
      report.summary.warnings > 0 ||
      fixables.length > 0;

    if (shouldPrompt) {
      fixesApplied = await applyFixesInteractive(
        fixables,
        Boolean(options.yes),
        Boolean(options.fix),
      );
    }

    if (fixesApplied.some((f) => f.applied)) {
      spin.start("Re-running checks after fixes...");
      report = await runDoctor(env);
      spin.stop("Re-check complete");
      for (const section of report.sections) {
        printInteractiveSection(section);
      }
      report.fixesApplied = fixesApplied;
    }
  }

  const s = report.summary;
  const summaryText = `${s.errors} errors, ${s.warnings} warnings, ${s.passed} passed`;
  if (s.errors > 0) {
    p.outro(`${ANSI.red}Doctor found issues:${ANSI.reset} ${summaryText}`);
  } else if (s.warnings > 0) {
    p.outro(`${ANSI.yellow}Doctor completed with warnings:${ANSI.reset} ${summaryText}`);
  } else {
    p.outro(`${ANSI.green}All checks passed:${ANSI.reset} ${summaryText}`);
  }

  return report;
}

async function runPlainDoctor(
  options: DoctorCommandOptions,
  quiet: boolean,
): Promise<DoctorReport> {
  const env = createDefaultDoctorEnv({
    registryDir: options.dir,
    offline: Boolean(options.offline),
  });

  let report = await runDoctor(env);

  if (options.fix || options.yes) {
    const fixables = collectFixableChecks(report).filter(({ check }) => check.fix.safeAuto);
    const fixesApplied: AppliedFixRecord[] = [];
    for (const { check } of fixables) {
      try {
        const result = await check.fix.apply();
        fixesApplied.push({
          id: check.fix.id,
          code: check.code,
          title: check.fix.title,
          applied: result.applied,
          message: result.message,
        });
      } catch (err) {
        fixesApplied.push({
          id: check.fix.id,
          code: check.code,
          title: check.fix.title,
          applied: false,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (fixesApplied.length > 0) {
      report = await runDoctor(env);
      report.fixesApplied = fixesApplied;
    }
  }

  if (options.json) {
    process.stdout.write(renderDoctorJson(report));
  } else if (quiet) {
    process.stdout.write(renderDoctorQuiet(report));
  } else {
    process.stdout.write(renderDoctorText(report));
  }

  return report;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("Diagnose registry, proxy, client, and network issues and guide fixes")
    .option(
      "-d, --dir <path>",
      "Registry directory (default: search upward from current directory)",
    )
    .option("--fix", "Apply available fixes (interactive menu in TTY, safe auto-fixes otherwise)")
    .option("-y, --yes", "Apply safe automatic fixes without prompting")
    .option("--json", "Output diagnostic report as JSON")
    .option("--offline", "Skip live network connectivity probes")
    .option("--no-interactive", "Disable interactive prompts and spinners")
    .action(async (options: DoctorCommandOptions, command: Command) => {
      try {
        const globals = command.optsWithGlobals() as { quiet?: boolean };
        const quiet = Boolean(globals.quiet);
        if (options.json) {
          setQuiet(true);
        }
        const interactive =
          options.interactive !== false &&
          !options.json &&
          !quiet &&
          Boolean(process.stdout.isTTY) &&
          Boolean(process.stdin.isTTY);

        const report = interactive
          ? await runInteractiveDoctor(options)
          : await runPlainDoctor(options, quiet);

        if (reportHasErrors(report)) {
          process.exit(1);
        }
      } catch (error) {
        handleError(error);
      }
    });
}

export default registerDoctorCommand;
