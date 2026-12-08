/**
 * Configuration loader (TOML parsing)
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import * as toml from "toml";
import type { RegistryConfig } from "../core/types.ts";
import { DEFAULT_CONFIG } from "../core/types.ts";
import fs from "../utils/fs.ts";
import logger from "../utils/logger.ts";
import { CONFIG_FILE_NAME } from "./defaults.ts";
import { ConfigValidationError, validateConfig } from "./schema.ts";

/** Find the config file by searching up the directory tree */
export function findConfigFile(startDir?: string): string | null {
  let dir = startDir ? resolve(startDir) : process.cwd();

  while (true) {
    const configPath = join(dir, CONFIG_FILE_NAME);
    if (existsSync(configPath)) {
      return configPath;
    }

    const parent = resolve(dir, "..");
    if (parent === dir) {
      // Reached root
      return null;
    }
    dir = parent;
  }
}

/** Load configuration from a file */
export async function loadConfig(configPath?: string): Promise<RegistryConfig> {
  // If no path provided, search for config file
  const path = configPath ?? findConfigFile();

  if (!path || !existsSync(path)) {
    logger.debug("No config file found, using defaults");
    return structuredClone(DEFAULT_CONFIG);
  }

  logger.debug(`Loading config from ${path}`);

  try {
    const content = await fs.readText(path);
    const parsed = toml.parse(content);
    return validateConfig(parsed);
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      throw err;
    }
    throw new Error(`Failed to parse config file: ${err}`);
  }
}

/** Save configuration to a file */
export async function saveConfig(config: RegistryConfig, configPath: string): Promise<void> {
  const content = generateToml(config);
  await fs.writeText(configPath, content);
  logger.debug(`Saved config to ${configPath}`);
}

/** Generate TOML content from config object */
function generateToml(config: RegistryConfig): string {
  const lines: string[] = [];

  // Top-level keys must come before the first table, or TOML puts them in it
  if (config.default_source && config.sources?.length) {
    lines.push(`default_source = "${config.default_source}"`);
    lines.push("");
  }

  lines.push("[registry]");
  lines.push(`name = "${config.registry.name}"`);
  lines.push(`data_dir = "${config.registry.data_dir}"`);
  lines.push("");

  // Include upstream only if it exists (legacy format)
  if (config.upstream && !config.sources?.length) {
    lines.push("[upstream]");
    lines.push(`enabled = ${config.upstream.enabled}`);
    lines.push(`url = "${config.upstream.url}"`);
    lines.push(`index_url = "${config.upstream.index_url}"`);
    lines.push("");
  }

  // Include sources array (new format)
  if (config.sources && config.sources.length > 0) {
    for (const source of config.sources) {
      lines.push("[[sources]]");
      lines.push(`name = "${source.name}"`);
      lines.push(`type = "${source.type}"`);
      lines.push(`url = "${source.url}"`);
      lines.push(`index_url = "${source.index_url}"`);
      lines.push(`index_type = "${source.index_type}"`);
      if (source.package_url_pattern) {
        lines.push(`package_url_pattern = "${source.package_url_pattern}"`);
      }
      if (source.download_url) {
        lines.push(`download_url = "${source.download_url}"`);
      }
      if (source.symbols_url) {
        lines.push(`symbols_url = "${source.symbols_url}"`);
      }
      lines.push(`enabled = ${source.enabled}`);
      if (source.priority !== undefined) {
        lines.push(`priority = ${source.priority}`);
      }
      if (source.auth && source.auth.type !== "none") {
        lines.push("[sources.auth]");
        lines.push(`type = "${source.auth.type}"`);
        if (source.auth.token) {
          lines.push(`token = "${source.auth.token}"`);
        }
        if (source.auth.username) {
          lines.push(`username = "${source.auth.username}"`);
        }
        if (source.auth.password) {
          lines.push(`password = "${source.auth.password}"`);
        }
      }
      lines.push("");
    }
  }

  lines.push("[mirror]");
  lines.push(`auto_sync = ${config.mirror.auto_sync}`);
  lines.push(`sync_interval = "${config.mirror.sync_interval}"`);
  lines.push(`packages = [${config.mirror.packages.map((p) => `"${p}"`).join(", ")}]`);
  lines.push("");

  lines.push("[server]");
  lines.push(`host = "${config.server.host}"`);
  lines.push(`port = ${config.server.port}`);
  lines.push(`base_url = "${config.server.base_url}"`);
  lines.push("");

  if (config.server.smart_http) {
    lines.push("[server.smart_http]");
    lines.push(`enabled = ${config.server.smart_http.enabled}`);
    if (config.server.smart_http.git_http_backend_path) {
      lines.push(`git_http_backend_path = "${config.server.smart_http.git_http_backend_path}"`);
    }
    lines.push("");
  }

  if (config.proxy) {
    lines.push("[proxy]");
    lines.push(`enabled = ${config.proxy.enabled}`);
    lines.push(`index_refresh_interval = "${config.proxy.index_refresh_interval}"`);
    lines.push(`symbols_max_age = "${config.proxy.symbols_max_age}"`);
    lines.push("");
    const fallback = config.proxy.fallback;
    if (fallback) {
      lines.push("[proxy.fallback]");
      for (const [key, value] of Object.entries(fallback)) {
        if (value === undefined) continue;
        lines.push(`${key} = ${typeof value === "string" ? JSON.stringify(value) : value}`);
      }
      lines.push("");
    }
  }

  lines.push("[git]");
  lines.push(`remote_url = "${config.git.remote_url}"`);
  lines.push(`branch = "${config.git.branch}"`);
  lines.push(`auto_push = ${config.git.auto_push}`);

  return `${lines.join("\n")}\n`;
}

/** Create a default config file */
export async function createDefaultConfig(dir: string): Promise<string> {
  const configPath = join(dir, CONFIG_FILE_NAME);
  await saveConfig(DEFAULT_CONFIG, configPath);
  return configPath;
}

/** Get a config value by path (e.g., "server.port") */
export function getConfigValue(config: RegistryConfig, path: string): unknown {
  const parts = path.split(".");
  let current: unknown = config;

  for (const part of parts) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

const FORBIDDEN_PATH_PARTS = new Set(["__proto__", "constructor", "prototype"]);

/** Set a config value by path (e.g., "server.port" or "proxy.fallback.github") */
export function setConfigValue(config: RegistryConfig, path: string, value: unknown): void {
  const parts = path.split(".");
  if (parts.length === 0 || parts.some((part) => part === "" || FORBIDDEN_PATH_PARTS.has(part))) {
    throw new Error(`Invalid config path: ${path}`);
  }
  const lastPart = parts.pop() as string;

  let current: Record<string, unknown> = config as unknown as Record<string, unknown>;
  for (const part of parts) {
    const next = current[part];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      current[part] = created;
      current = created;
    } else if (next !== null && typeof next === "object" && !Array.isArray(next)) {
      current = next as Record<string, unknown>;
    } else {
      throw new Error(`Invalid config path: ${path}`);
    }
  }

  current[lastPart] = value;
}

export const configLoader = {
  find: findConfigFile,
  load: loadConfig,
  save: saveConfig,
  createDefault: createDefaultConfig,
  getValue: getConfigValue,
  setValue: setConfigValue,
};

export default configLoader;
