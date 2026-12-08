/**
 * Tests for `moonbit-registry doctor` diagnostic checks, fixes, and renderers
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config/loader.ts";
import {
  type DoctorEnv,
  collectFixableChecks,
  renderDoctorJson,
  renderDoctorQuiet,
  renderDoctorText,
  reportHasErrors,
  runDoctor,
} from "../../src/core/doctor/index.ts";
import { Registry } from "../../src/core/registry.ts";

function findCheck(report: Awaited<ReturnType<typeof runDoctor>>, code: string) {
  for (const section of report.sections) {
    for (const check of section.checks) {
      if (check.code === code) return check;
    }
  }
  return undefined;
}

describe("Doctor diagnostics and fixes", () => {
  let tempDir: string;
  let moonHome: string;
  let registryDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "moonbit-doctor-test-"));
    moonHome = join(tempDir, "moon-home");
    registryDir = join(tempDir, "registry");
    await mkdir(join(moonHome, "bin"), { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function writeFakeMoon(content: string, withMoonx = true): Promise<string> {
    const moon = join(moonHome, "bin", "moon");
    await writeFile(moon, content);
    await chmod(moon, 0o755);
    if (withMoonx) {
      const moonx = join(moonHome, "bin", "moonx");
      await writeFile(moonx, "#!/bin/sh\n");
      await chmod(moonx, 0o755);
    }
    return moon;
  }

  function makeEnv(overrides: Partial<DoctorEnv> = {}): DoctorEnv {
    return {
      cwd: tempDir,
      registryDir,
      env: { MOON_HOME: moonHome, GITHUB_TOKEN: "ghp_test" },
      platform: "darwin",
      homeDir: tempDir,
      fetch: (async (input: string | URL | Request) => {
        const url = input.toString();
        if (url.includes("api.github.com/rate_limit")) {
          return new Response("{}", {
            status: 200,
            headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000" },
          });
        }
        if (url.includes("mooncakes.io")) {
          return new Response("ok", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
      spawnSync: (cmd) => {
        if (cmd[1] === "version") {
          return { exitCode: 0, stdout: "moon 0.1.20261126 (ccd306a 2026-11-26)\n", stderr: "" };
        }
        if (cmd[0] === "git" && cmd[1] === "rev-parse") {
          return { exitCode: 0, stdout: "0123456789abcdef\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      which: () => null,
      findGitHttpBackend: () => "/usr/libexec/git-core/git-http-backend",
      offline: false,
      networkTimeoutMs: 2000,
      ...overrides,
    };
  }

  it("should report a clean bill of health when client, registry, and network are healthy", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    const reg = await Registry.init(registryDir);
    reg.addSource({
      name: "mooncakes",
      type: "mooncakes",
      url: "https://mooncakes.io",
      index_url: "https://mooncakes.io/git/index",
      index_type: "git",
      download_url: "https://download.mooncakes.io",
      symbols_url: "https://download.mooncakes.io/symbols.zip",
      enabled: true,
      priority: 100,
    });
    reg.setDefaultSource("mooncakes");
    await reg.saveConfig();
    await writeFile(
      join(moonHome, "config.json"),
      JSON.stringify({
        api: "https://mooncakes.io",
        index: "http://localhost:8080/git/index",
        download: "http://localhost:8080",
      }),
    );

    const report = await runDoctor(makeEnv());
    expect(reportHasErrors(report)).toBe(false);
    expect(report.summary.warnings).toBe(0);
    expect(findCheck(report, "client.moon")?.status).toBe("ok");
    expect(findCheck(report, "client.moonx")?.status).toBe("ok");
    expect(findCheck(report, "client.config")?.status).toBe("ok");
    expect(findCheck(report, "registry.config")?.status).toBe("ok");
    expect(findCheck(report, "registry.sources")?.status).toBe("ok");
    expect(findCheck(report, "registry.smart_http")?.status).toBe("ok");
    expect(findCheck(report, "network.download_host")?.status).toBe("ok");
    expect(findCheck(report, "network.github")?.status).toBe("ok");
  });

  it("should detect shadowed MOONCAKES_REGISTRY, corrupt config.json, and missing NO_PROXY", async () => {
    await writeFakeMoon("#!/bin/sh\n# old moon without hook flags\n");
    await Registry.init(registryDir);
    await writeFile(join(moonHome, "config.json"), "{ not valid json");

    const env = makeEnv({
      offline: true,
      env: {
        MOON_HOME: moonHome,
        MOONCAKES_REGISTRY: "http://localhost:8080",
        HTTPS_PROXY: "http://egress.corp:3128",
      },
    });
    const report = await runDoctor(env);

    expect(findCheck(report, "client.moon.hooks_unsupported")?.status).toBe("warn");
    expect(findCheck(report, "client.proxy_env.no_proxy_missing")?.status).toBe("warn");

    const badConfig = findCheck(report, "client.config.invalid");
    expect(badConfig?.status).toBe("error");
    expect(badConfig?.fix?.id).toBe("client.write_config_json");

    // Apply fix: backs up corrupt file and writes valid split config.json
    const fixResult = await badConfig?.fix?.apply();
    expect(fixResult?.applied).toBe(true);
    expect(existsSync(join(moonHome, "config.json.bak"))).toBe(true);
    const rewritten = JSON.parse(await readFile(join(moonHome, "config.json"), "utf8"));
    expect(rewritten).toEqual({
      api: "https://mooncakes.io",
      index: "http://localhost:8080/git/index",
      download: "http://localhost:8080",
    });

    // Re-running now shows shadowed MOONCAKES_REGISTRY warning
    const after = await runDoctor(env);
    expect(findCheck(after, "client.config")?.status).toBe("ok");
    expect(findCheck(after, "client.config.shadowed")?.status).toBe("warn");
  });

  it("should detect disabled Smart HTTP and missing manifest_url and fix both safely", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    await Registry.init(registryDir);
    const configPath = join(registryDir, "registry.toml");
    const cfg = await loadConfig(configPath);
    cfg.server.smart_http = { enabled: false };
    cfg.proxy = {
      enabled: true,
      index_refresh_interval: "10m",
      symbols_max_age: "1d",
      fallback: { github: true, toolchain: "current" },
    };
    await saveConfig(cfg, configPath);

    const env = makeEnv({ offline: true });
    const report = await runDoctor(env);

    const smartHttp = findCheck(report, "registry.smart_http.disabled");
    expect(smartHttp?.status).toBe("error");
    expect(smartHttp?.fix?.safeAuto).toBe(true);

    const manifests = findCheck(report, "proxy.fallback.no_manifests");
    expect(manifests?.status).toBe("warn");
    expect(manifests?.fix?.safeAuto).toBe(true);

    for (const { check } of collectFixableChecks(report)) {
      if (check.fix.safeAuto) await check.fix.apply();
    }

    const after = await runDoctor(env);
    expect(findCheck(after, "registry.smart_http")?.status).toBe("ok");
    expect(findCheck(after, "proxy.fallback.no_manifests")).toBeUndefined();
    const saved = await loadConfig(configPath);
    expect(saved.server.smart_http?.enabled).toBe(true);
    expect(saved.proxy?.fallback?.manifest_url).toContain("moonrockz/mooncakes-index");
  });

  it("should detect corporate 403 block on download.mooncakes.io and offer Scenario C fix", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    await Registry.init(registryDir);

    const env = makeEnv({
      fetch: (async (input: string | URL | Request) => {
        const url = input.toString();
        if (url.includes("download.mooncakes.io")) {
          return new Response("<html><title>Potentially Malicious Content</title></html>", {
            status: 403,
          });
        }
        if (url.includes("api.github.com/rate_limit")) {
          return new Response("{}", {
            status: 200,
            headers: { "x-ratelimit-remaining": "4900", "x-ratelimit-limit": "5000" },
          });
        }
        if (url.includes("mooncakes.io")) {
          return new Response("ok", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
    });

    const report = await runDoctor(env);
    const blocked = findCheck(report, "network.download.blocked_403");
    expect(blocked?.status).toBe("error");
    expect(blocked?.fix?.id).toBe("proxy.configure_scenario_c");

    // Apply Scenario C fix
    const result = await blocked?.fix?.apply();
    expect(result?.applied).toBe(true);

    const updated = await loadConfig(join(registryDir, "registry.toml"));
    expect(updated.default_source).toBe("moonrockz");
    expect(updated.proxy?.enabled).toBe(true);
    expect(updated.proxy?.fallback?.github).toBe(true);
    expect(updated.proxy?.fallback?.toolchain).toBe("current");
    const moonrockz = updated.sources?.find((s) => s.name === "moonrockz");
    expect(moonrockz?.download_url).toBe("http://127.0.0.1:9");

    // Re-running doctor now downgrades blocked_403 from error to warn because Scenario C is active
    const after = await runDoctor(env);
    expect(findCheck(after, "network.download.blocked_403")?.status).toBe("warn");
    expect(findCheck(after, "network.download.blocked_403")?.fix).toBeUndefined();
    expect(reportHasErrors(after)).toBe(false);
  });

  it("should still offer Scenario C fix when moonrockz preset targets download.mooncakes.io", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    const reg = await Registry.init(registryDir);
    reg.addSource({
      name: "moonrockz",
      type: "mooncakes",
      url: "https://mooncakes.io",
      index_url: "https://github.com/moonrockz/mooncakes-index.git",
      index_type: "git",
      download_url: "https://download.mooncakes.io",
      symbols_url: "https://download.mooncakes.io/symbols.zip",
      enabled: true,
      priority: 100,
    });
    reg.setDefaultSource("moonrockz");
    reg.config.proxy = {
      enabled: true,
      index_refresh_interval: "10m",
      symbols_max_age: "1d",
      fallback: { github: true, toolchain: "current" },
    };
    await reg.saveConfig();

    const env = makeEnv({
      fetch: (async (input: string | URL | Request) => {
        const url = input.toString();
        if (url.includes("download.mooncakes.io")) {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.includes("api.github.com/rate_limit")) {
          return new Response("{}", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const report = await runDoctor(env);
    const blocked = findCheck(report, "network.download.blocked_403");
    expect(blocked?.status).toBe("error");
    expect(blocked?.fix?.id).toBe("proxy.configure_scenario_c");
  });

  it("should detect TLS errors and warming local proxy server", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    await Registry.init(registryDir);

    const env = makeEnv({
      fetch: (async (input: string | URL | Request) => {
        const url = input.toString();
        if (url.includes("download.mooncakes.io")) {
          throw new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
        }
        if (url.endsWith("/health")) {
          return new Response('{"status":"ok"}', { status: 200 });
        }
        if (url.includes("localhost:8080/git/index")) {
          return new Response("Proxy index is not ready", { status: 503 });
        }
        if (url.includes("api.github.com")) {
          return new Response("{}", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const report = await runDoctor(env);
    const tls = findCheck(report, "network.download.tls_error");
    expect(tls?.status).toBe("error");
    expect(tls?.hint).toContain("NODE_EXTRA_CA_CERTS");
    expect(findCheck(report, "network.local_server.warming")?.status).toBe("warn");
  });

  it("should render text, quiet, and JSON formats cleanly", async () => {
    await writeFakeMoon("#!/bin/sh\n# MOON_IGNORE_PREBUILD run-postadd postadd\n");
    const env = makeEnv({ registryDir: undefined, offline: true });
    const report = await runDoctor(env);

    const text = renderDoctorText(report);
    expect(text).toContain("✓ MoonBit Client");
    expect(text).toContain("Summary:");

    const quiet = renderDoctorQuiet(report);
    expect(quiet).toContain("Summary: 0 errors, 0 warnings");

    const parsed = JSON.parse(renderDoctorJson(report));
    expect(parsed.schema_version).toBe(1);
    expect(Array.isArray(parsed.sections)).toBe(true);
    expect(parsed.summary.total).toBeGreaterThan(0);
  });
});
