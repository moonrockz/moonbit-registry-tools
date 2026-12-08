/**
 * Doctor runner orchestrating all diagnostic collectors with optional progress callbacks.
 */

import { homedir } from "node:os";
import { findGitHttpBackend } from "../../utils/git-http-backend.ts";
import {
  collectClientSection,
  collectNetworkSection,
  collectProxySection,
  collectRegistrySection,
  createInitialContext,
  discoverRegistry,
} from "./collectors.ts";
import {
  type DoctorEnv,
  type DoctorReport,
  type DoctorSection,
  type DoctorSectionId,
  summarizeSections,
} from "./types.ts";

export * from "./types.ts";
export * from "./render.ts";

const DEFAULT_NETWORK_TIMEOUT_MS = 5000;

export function createDefaultDoctorEnv(overrides: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    cwd: process.cwd(),
    env: process.env,
    platform: process.platform,
    homeDir: homedir(),
    fetch: (input, init) => fetch(input, init),
    spawnSync: (cmd, options) => {
      const result = Bun.spawnSync(cmd, {
        cwd: options?.cwd,
        env: options?.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
    which: (cmd) => Bun.which(cmd),
    findGitHttpBackend: (customPath) => findGitHttpBackend(customPath),
    offline: false,
    networkTimeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    ...overrides,
  };
}

export interface RunDoctorHooks {
  onSectionStart?: (id: DoctorSectionId, title: string) => void;
  onSectionComplete?: (section: DoctorSection) => void;
}

/** Run all diagnostic sections in order and assemble a DoctorReport */
export async function runDoctor(env: DoctorEnv, hooks: RunDoctorHooks = {}): Promise<DoctorReport> {
  const ctx = createInitialContext(env);
  await discoverRegistry(env, ctx);

  const runners: Array<{
    id: DoctorSectionId;
    title: string;
    run: () => Promise<DoctorSection>;
  }> = [
    { id: "client", title: "MoonBit Client", run: () => collectClientSection(env, ctx) },
    { id: "registry", title: "Registry & Sources", run: () => collectRegistrySection(env, ctx) },
    { id: "proxy", title: "Proxy & Fallbacks", run: () => collectProxySection(env, ctx) },
    {
      id: "network",
      title: "Connectivity & Upstream Probes",
      run: () => collectNetworkSection(env, ctx),
    },
  ];

  const sections: DoctorSection[] = [];
  for (const runner of runners) {
    hooks.onSectionStart?.(runner.id, runner.title);
    const section = await runner.run();
    sections.push(section);
    hooks.onSectionComplete?.(section);
  }

  return {
    schemaVersion: 1,
    sections,
    summary: summarizeSections(sections),
  };
}
