/**
 * Diagnostic collectors and fixes for `moonbit-registry doctor`.
 *
 * Four sections:
 * 1. client   — moon/moonx installation, hook support, $MOON_HOME/config.json, proxy env vars
 * 2. registry — registry.toml validity, sources, git index, Smart HTTP / git-http-backend
 * 3. proxy    — proxy mode, fallback toolchain & moonup readiness, manifests, GITHUB_TOKEN
 * 4. network  — live probes for mooncakes.io, download.mooncakes.io (403/TLS/timeout),
 *               GitHub API rate limit, and local proxy server reachability
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CONFIG_FILE_NAME, DATA_DIRS, PREDEFINED_SOURCES } from "../../config/defaults.ts";
import { findConfigFile, loadConfig, saveConfig } from "../../config/loader.ts";
import {
  ConfigValidationError,
  resolveFallbackConfig,
  resolveProxyConfig,
} from "../../config/schema.ts";
import { Registry } from "../registry.ts";
import { SourceManager } from "../source-manager.ts";
import { checkBinaryHookSupport } from "../toolchain.ts";
import type { MirrorSource, RegistryConfig } from "../types.ts";
import type { DoctorCheck, DoctorEnv, DoctorSection } from "./types.ts";

const MOONROCKZ_MANIFEST_URL =
  "https://raw.githubusercontent.com/moonrockz/mooncakes-index/main/manifests";

/** Shared facts gathered while scanning so later sections can make smarter suggestions */
export interface DoctorContext {
  moonHome: string;
  toolchainRoot: string;
  moonBinary: string | null;
  moonCompatible: boolean;
  clientConfigUrl: string | null;
  configPath: string | null;
  registryDir: string | null;
  config: RegistryConfig | null;
  localServerUrl: string | null;
  downloadBlocked: boolean;
  githubReachable: boolean;
}

export function createInitialContext(env: DoctorEnv): DoctorContext {
  const moonHome = env.env.MOON_HOME ?? join(env.homeDir, ".moon");
  const toolchainRoot = env.env.MOON_TOOLCHAIN_ROOT ?? moonHome;
  return {
    moonHome,
    toolchainRoot,
    moonBinary: null,
    moonCompatible: false,
    clientConfigUrl: null,
    configPath: null,
    registryDir: null,
    config: null,
    localServerUrl: null,
    downloadBlocked: false,
    githubReachable: false,
  };
}

function exeName(base: string, platform: string): string {
  return platform === "win32" ? `${base}.exe` : base;
}

function resolveMoonBinary(env: DoctorEnv, ctx: DoctorContext): string | null {
  const binName = exeName("moon", env.platform);
  const direct = join(ctx.toolchainRoot, "bin", binName);
  if (existsSync(direct)) return direct;
  return env.which("moon");
}

function resolveLocalRegistryUrl(config: RegistryConfig): string {
  if (config.server.base_url && config.server.base_url.trim() !== "") {
    return config.server.base_url.replace(/\/+$/, "");
  }
  const host =
    config.server.host === "0.0.0.0" || config.server.host === "::"
      ? "127.0.0.1"
      : config.server.host;
  return `http://${host}:${config.server.port}`;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function noProxyCoversLocalhost(noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const entries = noProxy
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return entries.includes("127.0.0.1") || entries.includes("localhost") || entries.includes("*");
}

function firstLine(text: string): string {
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (line !== "") return line;
  }
  return "";
}

/** Resolve registry.toml path and load it up front so client/proxy/network checks can see it */
export async function discoverRegistry(env: DoctorEnv, ctx: DoctorContext): Promise<void> {
  if (env.registryDir) {
    const dir = resolve(env.cwd, env.registryDir);
    const candidate = join(dir, CONFIG_FILE_NAME);
    ctx.registryDir = dir;
    ctx.configPath = existsSync(candidate) ? candidate : null;
  } else {
    const found = findConfigFile(env.cwd);
    if (found) {
      ctx.configPath = found;
      ctx.registryDir = dirname(found);
    }
  }

  if (ctx.configPath) {
    try {
      ctx.config = await loadConfig(ctx.configPath);
      ctx.localServerUrl = resolveLocalRegistryUrl(ctx.config);
    } catch {
      ctx.config = null;
    }
  }
}

// -----------------------------------------------------------------------------
// Section 1: MoonBit Client Setup

export async function collectClientSection(
  env: DoctorEnv,
  ctx: DoctorContext,
): Promise<DoctorSection> {
  const checks: DoctorCheck[] = [];

  // 1. moon binary + version + hook support
  const moonBin = resolveMoonBinary(env, ctx);
  ctx.moonBinary = moonBin;
  if (!moonBin) {
    checks.push({
      code: "client.moon.missing",
      status: "warn",
      text: "moon CLI not found on MOON_TOOLCHAIN_ROOT, MOON_HOME, or PATH",
      hint: "Install the MoonBit toolchain (https://www.moonbitlang.com/download) or set MOON_HOME / MOON_TOOLCHAIN_ROOT.",
    });
  } else {
    const ver = env.spawnSync([moonBin, "version"], { env: env.env });
    const versionText = firstLine(ver.stdout || ver.stderr);
    let hookProblem: string | null = null;
    try {
      hookProblem = checkBinaryHookSupport(await readFile(moonBin));
    } catch {
      hookProblem = "could not be read to verify hook-disable flags";
    }
    ctx.moonCompatible = hookProblem === null;

    if (ver.exitCode !== 0) {
      checks.push({
        code: "client.moon.failed",
        status: "error",
        text: `moon binary at ${moonBin} failed to run \`moon version\``,
        hint: versionText || "Reinstall the MoonBit toolchain.",
      });
    } else if (hookProblem) {
      checks.push({
        code: "client.moon.hooks_unsupported",
        status: "warn",
        text: `${versionText || "moon"} (${moonBin}) ${hookProblem}`,
        hint: 'Upgrade moon (>= 2025-05-29) if you plan to run proxy fallbacks with toolchain = "current".',
      });
    } else {
      checks.push({
        code: "client.moon",
        status: "ok",
        text: `${versionText || "moon"} (${moonBin})`,
      });
    }

    // 2. moonx sibling / PATH
    const moonxSibling = join(dirname(moonBin), exeName("moonx", env.platform));
    const moonxPath = existsSync(moonxSibling) ? moonxSibling : env.which("moonx");
    if (moonxPath) {
      checks.push({
        code: "client.moonx",
        status: "ok",
        text: `moonx available (${moonxPath})`,
      });
    } else {
      checks.push({
        code: "client.moonx.missing",
        status: "neutral",
        text: "moonx not found next to moon or on PATH",
        hint: "Newer MoonBit toolchains bundle moonx for running .mbtx scripts and prebuilt wasm packages.",
      });
    }
  }

  // 3. $MOON_HOME/config.json and MOONCAKES_REGISTRY precedence
  const clientConfigPath = join(ctx.moonHome, "config.json");
  const envRegistry = env.env.MOONCAKES_REGISTRY;
  const targetProxyUrl = ctx.localServerUrl;

  const makeWriteClientConfigFix = (backupCorrupt = false) =>
    targetProxyUrl
      ? {
          id: "client.write_config_json",
          title: `Point ${clientConfigPath} at ${targetProxyUrl}`,
          description: backupCorrupt
            ? `Back up invalid config.json to config.json.bak and write split config pointing index and download at ${targetProxyUrl}`
            : `Write ${clientConfigPath} with api=https://mooncakes.io, index=${targetProxyUrl}/git/index, download=${targetProxyUrl}`,
          safeAuto: false,
          apply: async () => {
            await mkdir(ctx.moonHome, { recursive: true });
            if (backupCorrupt && existsSync(clientConfigPath)) {
              await copyFile(clientConfigPath, `${clientConfigPath}.bak`);
            }
            const payload = {
              api: "https://mooncakes.io",
              index: `${targetProxyUrl}/git/index`,
              download: targetProxyUrl,
            };
            await writeFile(clientConfigPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
            return {
              applied: true,
              message: `Wrote ${clientConfigPath} pointing at ${targetProxyUrl}`,
            };
          },
        }
      : undefined;

  if (existsSync(clientConfigPath)) {
    let parsed: Record<string, unknown> | null = null;
    let parseError: string | null = null;
    try {
      const raw = JSON.parse(await readFile(clientConfigPath, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      } else {
        parseError = "JSON root must be an object";
      }
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }

    if (parseError || !parsed) {
      checks.push({
        code: "client.config.invalid",
        status: "error",
        text: `${clientConfigPath} is not valid JSON (${parseError})`,
        hint: "Fix or remove config.json so moon can read registry endpoints.",
        fix: makeWriteClientConfigFix(true),
      });
    } else {
      const hasSplit =
        typeof parsed.api === "string" &&
        typeof parsed.index === "string" &&
        typeof parsed.download === "string";
      const hasLegacy = typeof parsed.registry === "string" && typeof parsed.index === "string";

      if (!hasSplit && !hasLegacy) {
        checks.push({
          code: "client.config.incomplete",
          status: "error",
          text: `${clientConfigPath} is missing required registry fields`,
          hint: 'Use {"api": "https://mooncakes.io", "index": "<proxy>/git/index", "download": "<proxy>"}.',
          fix: makeWriteClientConfigFix(true),
        });
      } else {
        const downloadUrl = hasSplit ? (parsed.download as string) : (parsed.registry as string);
        const indexUrl = parsed.index as string;
        ctx.clientConfigUrl = downloadUrl;

        const pointsAtLocal =
          targetProxyUrl !== null && downloadUrl.replace(/\/+$/, "") === targetProxyUrl;

        if (hasLegacy) {
          checks.push({
            code: "client.config.legacy",
            status: "warn",
            text: `${clientConfigPath} uses legacy "registry" format (${parsed.registry})`,
            hint: "Switch to the split { api, index, download } format so moon uses /prebuild/... URLs and stays compatible when legacy config is dropped.",
            fix: makeWriteClientConfigFix(false),
          });
        } else if (targetProxyUrl && !pointsAtLocal) {
          checks.push({
            code: "client.config.other_target",
            status: "warn",
            text: `${clientConfigPath} points at ${downloadUrl} (not this registry at ${targetProxyUrl})`,
            hint: `Update ${clientConfigPath} if you want moon to use this registry.`,
            fix: makeWriteClientConfigFix(false),
          });
        } else {
          checks.push({
            code: "client.config",
            status: "ok",
            text: `${clientConfigPath} configured (index: ${indexUrl}, download: ${downloadUrl})`,
          });
        }

        if (envRegistry) {
          checks.push({
            code: "client.config.shadowed",
            status: "warn",
            text: `MOONCAKES_REGISTRY=${envRegistry} is ignored because ${clientConfigPath} exists`,
            hint: "moon always prefers $MOON_HOME/config.json over MOONCAKES_REGISTRY. Unset MOONCAKES_REGISTRY or remove config.json to avoid confusion.",
          });
        }
      }
    }
  } else if (envRegistry) {
    ctx.clientConfigUrl = envRegistry;
    checks.push({
      code: "client.config.env",
      status: "ok",
      text: `Using MOONCAKES_REGISTRY=${envRegistry} (no ${clientConfigPath})`,
      hint: "For modern moon clients, $MOON_HOME/config.json with split api/index/download is recommended.",
      fix: makeWriteClientConfigFix(false),
    });
  } else {
    checks.push({
      code: "client.config.default",
      status: "neutral",
      text: `No ${clientConfigPath} and MOONCAKES_REGISTRY unset (moon uses mooncakes.io directly)`,
      hint: targetProxyUrl
        ? `Write ${clientConfigPath} to route moon through ${targetProxyUrl}.`
        : "Initialize a registry first, or write $MOON_HOME/config.json to point moon at a proxy.",
      fix: makeWriteClientConfigFix(false),
    });
  }

  // 4. Proxy environment variables vs local registry
  const proxyVar =
    env.env.HTTPS_PROXY ??
    env.env.https_proxy ??
    env.env.HTTP_PROXY ??
    env.env.http_proxy ??
    env.env.ALL_PROXY ??
    env.env.all_proxy;
  const noProxy = env.env.NO_PROXY ?? env.env.no_proxy;
  if (proxyVar) {
    const localTarget = ctx.localServerUrl ?? ctx.clientConfigUrl;
    if (localTarget && isLocalhostUrl(localTarget) && !noProxyCoversLocalhost(noProxy)) {
      checks.push({
        code: "client.proxy_env.no_proxy_missing",
        status: "warn",
        text: `Proxy env is set (${proxyVar}) but NO_PROXY does not include 127.0.0.1/localhost`,
        hint: "Set NO_PROXY=127.0.0.1,localhost so moon does not send local registry traffic through the egress proxy.",
      });
    } else {
      checks.push({
        code: "client.proxy_env",
        status: "ok",
        text: `HTTP proxy env set (${proxyVar}${noProxy ? `, NO_PROXY=${noProxy}` : ""})`,
      });
    }
  }

  return { id: "client", title: "MoonBit Client", checks };
}

// -----------------------------------------------------------------------------
// Section 2: Registry & Sources

export async function collectRegistrySection(
  env: DoctorEnv,
  ctx: DoctorContext,
): Promise<DoctorSection> {
  const checks: DoctorCheck[] = [];

  // 1. registry.toml discovery & validation
  if (!ctx.configPath) {
    const initTarget = env.registryDir ? resolve(env.cwd, env.registryDir) : env.cwd;
    checks.push({
      code: "registry.config.missing",
      status: "neutral",
      text: env.registryDir
        ? `No ${CONFIG_FILE_NAME} in ${initTarget}`
        : `No ${CONFIG_FILE_NAME} found in ${env.cwd} or parent directories`,
      hint: "Run `moonbit-registry init` or pass `--dir <path>` to inspect an existing registry.",
      fix: {
        id: "registry.init",
        title: `Initialize a new registry in ${initTarget}`,
        description: `Create ${join(initTarget, CONFIG_FILE_NAME)} and data directories`,
        safeAuto: false,
        apply: async () => {
          await Registry.init(initTarget);
          ctx.registryDir = initTarget;
          ctx.configPath = join(initTarget, CONFIG_FILE_NAME);
          ctx.config = await loadConfig(ctx.configPath);
          ctx.localServerUrl = resolveLocalRegistryUrl(ctx.config);
          return { applied: true, message: `Initialized registry in ${initTarget}` };
        },
      },
    });
    return { id: "registry", title: "Registry & Sources", checks };
  }

  let config: RegistryConfig;
  try {
    config = await loadConfig(ctx.configPath);
    ctx.config = config;
    ctx.localServerUrl = resolveLocalRegistryUrl(config);
    checks.push({
      code: "registry.config",
      status: "ok",
      text: `${ctx.configPath} is valid (registry "${config.registry.name}")`,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const fieldHint =
      err instanceof ConfigValidationError
        ? `Check field '${err.field}' in ${ctx.configPath}.`
        : `Fix TOML syntax in ${ctx.configPath}.`;
    checks.push({
      code: "registry.config.invalid",
      status: "error",
      text: `Invalid ${ctx.configPath}: ${detail}`,
      hint: fieldHint,
    });
    return { id: "registry", title: "Registry & Sources", checks };
  }

  const configPath = ctx.configPath;
  const registryDir = ctx.registryDir as string;

  // 2. Sources & default source
  const sm = new SourceManager(config);
  const sources = config.sources ?? [];
  const defaultSource = sm.getDefaultSource();

  if (sources.length === 0 && config.upstream) {
    checks.push({
      code: "registry.sources.legacy",
      status: "warn",
      text: `Using legacy [upstream] config (${config.upstream.url})`,
      hint: "Add a named source with `moonbit-registry source add mooncakes --from-preset mooncakes`.",
    });
  } else if (sources.length === 0) {
    checks.push({
      code: "registry.sources.none",
      status: "warn",
      text: "No upstream sources configured",
      hint: "Add a source preset (mooncakes or moonrockz).",
      fix: {
        id: "registry.add_mooncakes_source",
        title: "Add default mooncakes source",
        description: `Add [[sources]] "mooncakes" preset and set default_source = "mooncakes" in ${configPath}`,
        safeAuto: true,
        apply: async () => {
          const updated = await loadConfig(configPath);
          updated.sources = [
            ...(updated.sources ?? []),
            { name: "mooncakes", ...PREDEFINED_SOURCES.mooncakes },
          ];
          updated.default_source = "mooncakes";
          await saveConfig(updated, configPath);
          ctx.config = updated;
          return { applied: true, message: "Added mooncakes source and set as default" };
        },
      },
    });
  } else if (!defaultSource) {
    checks.push({
      code: "registry.sources.default_missing",
      status: "error",
      text: `default_source "${config.default_source ?? ""}" does not match any configured source`,
      hint: `Set default_source to one of: ${sources.map((s) => s.name).join(", ")}.`,
      fix: {
        id: "registry.fix_default_source",
        title: `Set default_source to "${sources[0].name}"`,
        description: `Update default_source in ${configPath}`,
        safeAuto: true,
        apply: async () => {
          const updated = await loadConfig(configPath);
          updated.default_source = sources[0].name;
          await saveConfig(updated, configPath);
          ctx.config = updated;
          return { applied: true, message: `Set default_source = "${sources[0].name}"` };
        },
      },
    });
  } else if (!defaultSource.enabled) {
    checks.push({
      code: "registry.sources.default_disabled",
      status: "error",
      text: `Default source "${defaultSource.name}" is disabled`,
      hint: `Run \`moonbit-registry source enable ${defaultSource.name}\` or choose another default source.`,
      fix: {
        id: "registry.enable_default_source",
        title: `Enable default source "${defaultSource.name}"`,
        description: `Set enabled = true on source "${defaultSource.name}" in ${configPath}`,
        safeAuto: true,
        apply: async () => {
          const updated = await loadConfig(configPath);
          const target = updated.sources?.find((s) => s.name === defaultSource.name);
          if (target) target.enabled = true;
          await saveConfig(updated, configPath);
          ctx.config = updated;
          return { applied: true, message: `Enabled source "${defaultSource.name}"` };
        },
      },
    });
  } else {
    const dl = defaultSource.download_url ?? defaultSource.url;
    checks.push({
      code: "registry.sources",
      status: "ok",
      text: `Default source "${defaultSource.name}" (index: ${defaultSource.index_url}, download: ${dl})`,
    });
  }

  // 3. Git index directory
  const dataDir = isAbsolute(config.registry.data_dir)
    ? config.registry.data_dir
    : resolve(registryDir, config.registry.data_dir);
  const indexDir = join(dataDir, DATA_DIRS.INDEX);

  if (!existsSync(join(indexDir, ".git"))) {
    checks.push({
      code: "registry.index.missing",
      status: "warn",
      text: `Git index repository is not initialized at ${indexDir}`,
      hint: "Initialize the index repository before serving.",
      fix: {
        id: "registry.init_index",
        title: `Initialize git index at ${indexDir}`,
        description: "Run git init on data/index and update server info",
        safeAuto: true,
        apply: async () => {
          const reg = await Registry.load(registryDir);
          await reg.indexManager.init();
          await reg.indexManager.updateServerInfo();
          return { applied: true, message: `Initialized git index at ${indexDir}` };
        },
      },
    });
  } else {
    const rev = env.spawnSync(["git", "rev-parse", "--verify", "HEAD"], {
      cwd: indexDir,
      env: env.env,
    });
    if (rev.exitCode !== 0) {
      checks.push({
        code: "registry.index.empty",
        status: "warn",
        text: `Git index at ${indexDir} has no commits yet`,
        hint: resolveProxyConfig(config).enabled
          ? "Start `moonbit-registry serve --proxy` to clone the upstream index, or run a refresh now."
          : "Mirror at least one package (`moonbit-registry mirror ...`) so `moon update` can clone `main`.",
      });
    } else {
      const sha = firstLine(rev.stdout).slice(0, 10);
      checks.push({
        code: "registry.index",
        status: "ok",
        text: `Git index ready at ${indexDir} (HEAD ${sha})`,
      });
    }
  }

  // 4. Smart HTTP / git-http-backend
  const smartHttpEnabled = config.server.smart_http?.enabled !== false;
  const backendPath = env.findGitHttpBackend(config.server.smart_http?.git_http_backend_path);

  if (!smartHttpEnabled) {
    checks.push({
      code: "registry.smart_http.disabled",
      status: "error",
      text: "Git Smart HTTP is disabled ([server.smart_http] enabled = false)",
      hint: "Modern moon uses shallow clones (`git clone --depth 1`), which require Smart HTTP.",
      fix: {
        id: "registry.enable_smart_http",
        title: "Enable Git Smart HTTP",
        description: `Set [server.smart_http] enabled = true in ${configPath}`,
        safeAuto: true,
        apply: async () => {
          const updated = await loadConfig(configPath);
          updated.server.smart_http = { ...updated.server.smart_http, enabled: true };
          await saveConfig(updated, configPath);
          ctx.config = updated;
          return { applied: true, message: "Enabled [server.smart_http]" };
        },
      },
    });
  } else if (!backendPath) {
    checks.push({
      code: "registry.smart_http.no_backend",
      status: "error",
      text: "git-http-backend executable was not found",
      hint: "Install git (with git-http-backend) or set [server.smart_http] git_http_backend_path in registry.toml.",
    });
  } else {
    checks.push({
      code: "registry.smart_http",
      status: "ok",
      text: `Smart HTTP ready (${backendPath})`,
    });
  }

  return { id: "registry", title: "Registry & Sources", checks };
}

// -----------------------------------------------------------------------------
// Section 3: Proxy & Fallbacks

export async function collectProxySection(
  env: DoctorEnv,
  ctx: DoctorContext,
): Promise<DoctorSection> {
  const checks: DoctorCheck[] = [];
  if (!ctx.config || !ctx.configPath || !ctx.registryDir) {
    checks.push({
      code: "proxy.skipped",
      status: "neutral",
      text: "No valid registry.toml loaded; proxy checks skipped",
    });
    return { id: "proxy", title: "Proxy & Fallbacks", checks };
  }

  const config = ctx.config;
  const configPath = ctx.configPath;
  const registryDir = ctx.registryDir;
  const proxy = resolveProxyConfig(config);
  const fallback = resolveFallbackConfig(config);

  if (proxy.enabled) {
    checks.push({
      code: "proxy.mode",
      status: "ok",
      text: `Proxy mode enabled (index refresh: ${proxy.index_refresh_interval}, symbols max age: ${proxy.symbols_max_age})`,
    });
  } else {
    checks.push({
      code: "proxy.mode.off",
      status: "neutral",
      text: "Proxy mode is off in registry.toml (mirror mode; pass `serve --proxy` to enable ad-hoc)",
    });
  }

  if (!fallback.github && !fallback.build_wasm) {
    checks.push({
      code: "proxy.fallback.off",
      status: "neutral",
      text: "Proxy fallbacks are off (github = false, build_wasm = false)",
    });
    return { id: "proxy", title: "Proxy & Fallbacks", checks };
  }

  // Fallback toolchain readiness
  const dataDir = isAbsolute(config.registry.data_dir)
    ? config.registry.data_dir
    : resolve(registryDir, config.registry.data_dir);
  let tcProblem: string | null = null;
  if (fallback.toolchain === "current") {
    const expectedMoon = join(ctx.toolchainRoot, "bin", exeName("moon", env.platform));
    if (!existsSync(expectedMoon)) {
      tcProblem = `moon is not installed at ${expectedMoon} (toolchain = "current")`;
    }
  } else {
    const moonupCmd = fallback.moonup;
    const moonupPath =
      isAbsolute(moonupCmd) || moonupCmd.includes("/") || moonupCmd.includes("\\")
        ? existsSync(moonupCmd)
          ? moonupCmd
          : null
        : env.which(moonupCmd);
    if (!moonupPath) {
      tcProblem = `moonup is not found at '${moonupCmd}' (toolchain = "${fallback.toolchain}"); install moonup or set [proxy.fallback] moonup`;
    } else {
      const shim = join(dirname(moonupPath), exeName("moonup-shim", env.platform));
      if (!existsSync(shim)) {
        tcProblem = `moonup-shim is not next to ${moonupPath}; moonup cannot install toolchains without it`;
      }
    }
  }
  if (tcProblem) {
    checks.push({
      code: "proxy.fallback.toolchain_unavailable",
      status: "error",
      text: `Fallback toolchain not ready: ${tcProblem}`,
      hint:
        fallback.toolchain === "auto" && ctx.moonCompatible
          ? 'Install moonup or set [proxy.fallback] toolchain = "current" to use the installed moon.'
          : "Install the required toolchain or update [proxy.fallback] toolchain.",
      fix:
        fallback.toolchain !== "current" && ctx.moonCompatible
          ? {
              id: "proxy.toolchain_current",
              title: 'Switch [proxy.fallback] toolchain to "current"',
              description: `Set toolchain = "current" in ${configPath} to use the installed moon without moonup`,
              safeAuto: false,
              apply: async () => {
                const updated = await loadConfig(configPath);
                const curProxy = resolveProxyConfig(updated);
                updated.proxy = {
                  ...curProxy,
                  fallback: { ...curProxy.fallback, toolchain: "current" },
                };
                await saveConfig(updated, configPath);
                ctx.config = updated;
                return { applied: true, message: 'Set [proxy.fallback] toolchain = "current"' };
              },
            }
          : undefined,
    });
  } else if (fallback.toolchain === "current" && !ctx.moonCompatible && ctx.moonBinary) {
    checks.push({
      code: "proxy.fallback.toolchain_hooks_unsupported",
      status: "error",
      text: `Installed moon (${ctx.moonBinary}) cannot turn off package hooks, so fallback builds will refuse it`,
      hint: 'Upgrade moon (>= 2025-05-29) or switch [proxy.fallback] toolchain to "auto" with moonup.',
    });
  } else {
    const enabledList = [
      fallback.github ? "github" : null,
      fallback.build_wasm ? "build_wasm" : null,
    ]
      .filter(Boolean)
      .join(", ");
    checks.push({
      code: "proxy.fallback.ready",
      status: "ok",
      text: `Fallbacks ready (${enabledList}; toolchain = "${fallback.toolchain}")`,
    });
  }

  // GitHub-specific checks
  if (fallback.github) {
    if (!env.env.GITHUB_TOKEN) {
      checks.push({
        code: "proxy.fallback.no_github_token",
        status: "warn",
        text: "GITHUB_TOKEN is not set (GitHub API is limited to 60 requests/hour)",
        hint: "Export GITHUB_TOKEN with public repo read access to avoid rate limits during GitHub rebuilds.",
      });
    } else {
      checks.push({
        code: "proxy.fallback.github_token",
        status: "ok",
        text: "GITHUB_TOKEN is set for GitHub tag downloads",
      });
    }

    // Check manifest availability: manifests/ in served index, moonrockz source, or manifest_url
    const indexDir = join(dataDir, DATA_DIRS.INDEX);
    const hasLocalManifests = existsSync(join(indexDir, "manifests"));
    const sm = new SourceManager(config);
    const defSource = sm.getDefaultSource();
    const usesMoonrockzIndex = defSource?.index_url.includes("moonrockz/mooncakes-index") ?? false;

    if (!hasLocalManifests && !usesMoonrockzIndex && !fallback.manifest_url) {
      checks.push({
        code: "proxy.fallback.no_manifests",
        status: "warn",
        text: "GitHub rebuild is enabled, but the default index has no manifests/ and manifest_url is unset",
        hint: `Use the moonrockz preset or set [proxy.fallback] manifest_url = "${MOONROCKZ_MANIFEST_URL}".`,
        fix: {
          id: "proxy.set_manifest_url",
          title: "Set [proxy.fallback] manifest_url to moonrockz/mooncakes-index",
          description: `Set manifest_url = "${MOONROCKZ_MANIFEST_URL}" in ${configPath}`,
          safeAuto: true,
          apply: async () => {
            const updated = await loadConfig(configPath);
            const curProxy = resolveProxyConfig(updated);
            updated.proxy = {
              ...curProxy,
              fallback: { ...curProxy.fallback, manifest_url: MOONROCKZ_MANIFEST_URL },
            };
            await saveConfig(updated, configPath);
            ctx.config = updated;
            return { applied: true, message: `Set manifest_url = "${MOONROCKZ_MANIFEST_URL}"` };
          },
        },
      });
    }
  }

  return { id: "proxy", title: "Proxy & Fallbacks", checks };
}

// -----------------------------------------------------------------------------
// Section 4: Network & Corporate-Block Diagnostics

interface ProbeOutcome {
  ok: boolean;
  status?: number;
  error?: string;
  tlsError?: boolean;
  bodySnippet?: string;
  headers?: Headers;
}

async function probeUrl(
  env: DoctorEnv,
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<ProbeOutcome> {
  try {
    const response = await env.fetch(url, {
      method: options.method ?? "GET",
      headers: options.headers,
      redirect: "follow",
      signal: AbortSignal.timeout(env.networkTimeoutMs),
    });
    let bodySnippet: string | undefined;
    if (!response.ok && (options.method ?? "GET") !== "HEAD") {
      try {
        bodySnippet = (await response.text()).slice(0, 200);
      } catch {
        // ignore body read failures
      }
    }
    return { ok: response.ok, status: response.status, bodySnippet, headers: response.headers };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const tlsError =
      /certificate|tls|ssl|self[- ]signed|unable_to_verify_leaf_signature|unknownissuer/i.test(msg);
    return { ok: false, error: msg, tlsError };
  }
}

export async function collectNetworkSection(
  env: DoctorEnv,
  ctx: DoctorContext,
): Promise<DoctorSection> {
  const checks: DoctorCheck[] = [];

  if (env.offline) {
    checks.push({
      code: "network.skipped",
      status: "neutral",
      text: "Network probes skipped (--offline)",
    });
    return { id: "network", title: "Connectivity & Upstream Probes", checks };
  }

  // Probe upstream index, download host, GitHub API, and local server in parallel
  const ghHeaders: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (env.env.GITHUB_TOKEN) {
    ghHeaders.Authorization = `Bearer ${env.env.GITHUB_TOKEN}`;
  }

  const localUrl =
    ctx.localServerUrl ??
    (ctx.clientConfigUrl && isLocalhostUrl(ctx.clientConfigUrl)
      ? ctx.clientConfigUrl.replace(/\/+$/, "")
      : null);

  const [indexProbe, downloadProbe, githubProbe, localProbe] = await Promise.all([
    probeUrl(env, "https://mooncakes.io/git/index/info/refs?service=git-upload-pack"),
    probeUrl(env, "https://download.mooncakes.io/symbols.zip", { method: "HEAD" }),
    probeUrl(env, "https://api.github.com/rate_limit", { headers: ghHeaders }),
    localUrl ? probeUrl(env, `${localUrl}/health`) : Promise.resolve(null),
  ]);

  ctx.githubReachable = githubProbe.ok || githubProbe.status === 403;

  // 1. mooncakes.io Git index
  if (indexProbe.ok) {
    checks.push({
      code: "network.mooncakes_index",
      status: "ok",
      text: "mooncakes.io git index is reachable (HTTP 200)",
    });
  } else if (indexProbe.tlsError) {
    checks.push({
      code: "network.mooncakes_index.tls_error",
      status: "error",
      text: `mooncakes.io TLS check failed: ${indexProbe.error}`,
      hint: "For a corporate TLS-inspecting proxy, set NODE_EXTRA_CA_CERTS, GIT_SSL_CAINFO, and SSL_CERT_FILE to your corporate CA bundle (Corporate Network recipe, scenario B).",
    });
  } else {
    const why = indexProbe.status
      ? `HTTP ${indexProbe.status}`
      : (indexProbe.error ?? "unreachable");
    checks.push({
      code: "network.mooncakes_index.unreachable",
      status: "warn",
      text: `mooncakes.io git index is not reachable (${why})`,
      hint: "Use the `moonrockz` preset to mirror the index from github.com/moonrockz/mooncakes-index.",
    });
  }

  // 2. download.mooncakes.io
  const alreadyScenarioC = isScenarioCConfigured(ctx.config);
  const scenarioCFix =
    ctx.configPath && ctx.githubReachable && !alreadyScenarioC
      ? {
          id: "proxy.configure_scenario_c",
          title:
            "Configure Corporate Network Scenario C (moonrockz index + GitHub rebuild fallback)",
          description: `Add/update moonrockz source with download_url=http://127.0.0.1:9, enable proxy mode and [proxy.fallback] github = true in ${ctx.configPath}`,
          safeAuto: false,
          apply: async () => {
            const updated = await loadConfig(ctx.configPath as string);
            const moonrockzSource: MirrorSource = {
              name: "moonrockz",
              ...PREDEFINED_SOURCES.moonrockz,
              download_url: "http://127.0.0.1:9",
              symbols_url: "http://127.0.0.1:9/symbols.zip",
            };
            const others = (updated.sources ?? []).filter((s) => s.name !== "moonrockz");
            updated.sources = [...others, moonrockzSource];
            updated.default_source = "moonrockz";
            const curProxy = resolveProxyConfig(updated);
            updated.proxy = {
              ...curProxy,
              enabled: true,
              fallback: {
                ...curProxy.fallback,
                github: true,
                toolchain: ctx.moonCompatible
                  ? "current"
                  : (curProxy.fallback?.toolchain ?? "auto"),
              },
            };
            await saveConfig(updated, ctx.configPath as string);
            ctx.config = updated;
            return {
              applied: true,
              message: `Configured Scenario C in ${ctx.configPath}`,
            };
          },
        }
      : undefined;

  if (downloadProbe.ok) {
    checks.push({
      code: "network.download_host",
      status: "ok",
      text: "download.mooncakes.io is reachable (HTTP 200)",
    });
  } else if (downloadProbe.status === 403) {
    ctx.downloadBlocked = true;
    checks.push({
      code: "network.download.blocked_403",
      status: alreadyScenarioC ? "warn" : "error",
      text: "download.mooncakes.io returned HTTP 403 Forbidden (likely blocked by a corporate web gateway)",
      hint: alreadyScenarioC
        ? "Scenario C is already configured in registry.toml; zips will be rebuilt from GitHub tags."
        : "Use Corporate Network Scenario C: moonrockz preset with --download-url http://127.0.0.1:9 and [proxy.fallback] github = true.",
      fix: scenarioCFix,
    });
  } else if (downloadProbe.tlsError) {
    ctx.downloadBlocked = true;
    checks.push({
      code: "network.download.tls_error",
      status: "error",
      text: `download.mooncakes.io TLS check failed: ${downloadProbe.error}`,
      hint: "Set NODE_EXTRA_CA_CERTS, GIT_SSL_CAINFO, and SSL_CERT_FILE to your corporate CA certificate.",
    });
  } else {
    ctx.downloadBlocked = true;
    const why = downloadProbe.status
      ? `HTTP ${downloadProbe.status}`
      : (downloadProbe.error ?? "unreachable");
    checks.push({
      code: "network.download.unreachable",
      status: alreadyScenarioC ? "warn" : "error",
      text: `download.mooncakes.io is unreachable (${why})`,
      hint: alreadyScenarioC
        ? "Scenario C is already configured in registry.toml; zips will be rebuilt from GitHub tags."
        : "If GitHub is allowed on this network, switch to Corporate Network Scenario C (moonrockz preset + GitHub rebuild fallback).",
      fix: scenarioCFix,
    });
  }

  // 3. GitHub API
  if (githubProbe.ok) {
    const remaining = githubProbe.headers?.get("x-ratelimit-remaining");
    const limit = githubProbe.headers?.get("x-ratelimit-limit");
    const rateInfo = remaining && limit ? ` (rate limit: ${remaining}/${limit} remaining)` : "";
    const lowRate = remaining !== null && remaining !== undefined && Number(remaining) < 10;
    checks.push({
      code: lowRate ? "network.github.rate_low" : "network.github",
      status: lowRate ? "warn" : "ok",
      text: `GitHub API is reachable${rateInfo}`,
      hint: lowRate ? "Set GITHUB_TOKEN to raise the GitHub API rate limit." : undefined,
    });
  } else {
    const why = githubProbe.status
      ? `HTTP ${githubProbe.status}`
      : (githubProbe.error ?? "unreachable");
    checks.push({
      code: "network.github.unreachable",
      status: "warn",
      text: `GitHub API is not reachable (${why})`,
      hint: "GitHub rebuild fallbacks require access to api.github.com and codeload.github.com.",
    });
  }

  // 4. Local proxy server reachability
  if (localUrl && localProbe) {
    if (localProbe.ok) {
      const idxCheck = await probeUrl(
        env,
        `${localUrl}/git/index/info/refs?service=git-upload-pack`,
      );
      if (idxCheck.ok) {
        checks.push({
          code: "network.local_server",
          status: "ok",
          text: `Local registry server at ${localUrl} is running and serving the git index`,
        });
      } else if (idxCheck.status === 503) {
        checks.push({
          code: "network.local_server.warming",
          status: "warn",
          text: `Local registry server at ${localUrl} is running, but the proxy index is still warming up (HTTP 503)`,
          hint: "Wait a moment for the initial index clone to finish, then run `moon update`.",
        });
      } else {
        checks.push({
          code: "network.local_server.index_error",
          status: "warn",
          text: `Local registry server at ${localUrl} is up, but /git/index returned ${idxCheck.status ?? idxCheck.error}`,
          hint: "Check Smart HTTP / git-http-backend configuration and server logs.",
        });
      }
    } else {
      checks.push({
        code: "network.local_server.stopped",
        status: "neutral",
        text: `Local registry server at ${localUrl} is not currently running`,
        hint:
          ctx.config && resolveProxyConfig(ctx.config).enabled
            ? "Start it with `moonbit-registry serve --proxy`."
            : "Start it with `moonbit-registry serve`.",
      });
    }
  }

  return { id: "network", title: "Connectivity & Upstream Probes", checks };
}

function extractHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isScenarioCConfigured(config: RegistryConfig | null): boolean {
  if (!config) return false;
  const proxy = resolveProxyConfig(config);
  const fallback = resolveFallbackConfig(config);
  if (!proxy.enabled || !fallback.github) return false;
  const def = new SourceManager(config).getDefaultSource();
  if (!def?.index_url.includes("moonrockz/mooncakes-index")) return false;
  const downloadHost = extractHostname(def.download_url ?? def.url);
  return (
    downloadHost !== null &&
    downloadHost !== "download.mooncakes.io" &&
    downloadHost !== "mooncakes.io"
  );
}
