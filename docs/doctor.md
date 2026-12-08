---
layout: default
title: Doctor
nav_order: 5
---

# Doctor

Diagnose MoonBit client, registry, proxy fallback, and corporate network issues and apply guided fixes.
{: .fs-6 .fw-300 }

---

## Overview

`moonbit-registry doctor` inspects your local MoonBit toolchain setup, `registry.toml`, Git Smart HTTP backend, proxy fallback readiness, and live upstream connectivity.

In an interactive terminal, `doctor` runs each check group with live progress indicators and opens a multi-select fix menu for any fixable issues it finds, then re-runs the checks to confirm the result. In scripts or CI (non-TTY, `--no-interactive`, `--quiet`, or `--json`), it prints a structured report and exits with status `1` if any errors remain.

```bash
# Run interactive diagnostics and guided fixes
moonbit-registry doctor

# Inspect a specific registry directory
moonbit-registry doctor -d ./my-proxy

# Skip live network probes
moonbit-registry doctor --offline

# Apply safe automatic fixes non-interactively
moonbit-registry doctor -d ./my-proxy --fix --no-interactive

# Machine-readable JSON report (schema_version: 1)
moonbit-registry doctor --json
```

## Options

| Flag | Description |
|------|-------------|
| `-d, --dir <path>` | Registry directory (defaults to searching upward from the current directory for `registry.toml`) |
| `--fix` | Apply available fixes (pre-selects safe fixes in interactive mode; runs safe automatic fixes in non-interactive mode) |
| `-y, --yes` | Apply safe automatic fixes without prompting |
| `--json` | Output the diagnostic report as JSON (`schema_version: 1`) |
| `--offline` | Skip live network connectivity probes |
| `--no-interactive` | Print plain-text output without interactive prompts or spinners |
| `-q, --quiet` | Print only warnings, errors (with codes), and the summary line |

## What Doctor Checks

### 1. MoonBit Client

- **`moon` binary and hook compatibility**: locates `moon` via `MOON_TOOLCHAIN_ROOT`, `MOON_HOME`, or `PATH`, runs `moon version`, and checks whether the binary supports disabling package hooks (`MOON_IGNORE_PREBUILD`, plus `MOON_IGNORE_POSTADD` on older releases or `moon run-postadd` on releases since 2026-11-18).
- **`moonx` availability**: checks whether `moonx` is installed next to `moon` or on `PATH`.
- **`$MOON_HOME/config.json` and `MOONCAKES_REGISTRY`**: validates `config.json`, detects the legacy `registry` form vs the split `{ api, index, download }` form, checks whether it points at your local registry, and warns when `MOONCAKES_REGISTRY` is shadowed by an existing `config.json`.
- **Proxy environment variables**: warns when `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` is set without `127.0.0.1`/`localhost` in `NO_PROXY` while targeting a local registry.

### 2. Registry & Sources

- **`registry.toml`**: discovers and validates configuration fields and TOML syntax.
- **Sources**: verifies that `default_source` exists and is enabled, and notes when legacy `[upstream]` is still in use.
- **Git index**: checks whether `<data_dir>/index` is initialized and has a commit on `HEAD`.
- **Git Smart HTTP**: verifies `[server.smart_http] enabled = true` and locates `git-http-backend`, which modern `moon` needs for shallow clones (`git clone --depth 1`).

### 3. Proxy & Fallbacks

- **Proxy mode**: reports whether `[proxy] enabled = true` (or whether `--proxy` must be passed at runtime).
- **Fallback toolchain readiness**: when `github = true` or `build_wasm = true`, checks that `moon` (for `toolchain = "current"`) or `moonup` + `moonup-shim` (for `auto` / pinned versions) is ready and hook-safe.
- **GitHub token & manifests**: warns if `GITHUB_TOKEN` is unset (60 req/hr limit) or if GitHub rebuilds are enabled on an index without `manifests/` and no `manifest_url`.

### 4. Connectivity & Upstream Probes

Skipped when `--offline` is passed. Probes run in parallel with a short timeout:

- **`mooncakes.io` git index**: checks reachability and TLS validity.
- **`download.mooncakes.io`**: detects corporate gateway `403 Forbidden` blocks, timeouts, and TLS-inspection certificate errors (pointing to `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, and `SSL_CERT_FILE`).
- **GitHub API**: checks `api.github.com/rate_limit` reachability and remaining quota.
- **Local registry server**: when a local server URL is configured, probes `/health` and `/git/index` to see if the server is running, stopped, or warming up (`HTTP 503`).

## Guided Fixes

Fixes marked **Safe auto** run automatically with `--fix --no-interactive` or `--yes`. Guided fixes that change upstream strategy or user-level files (`$MOON_HOME/config.json`, new registry directory, Scenario C) require selection in the interactive menu.

| Fix ID | Safe auto | What it does |
|--------|-----------|--------------|
| `registry.init` | No | Initializes a new `registry.toml` and `data/` directory |
| `registry.add_mooncakes_source` | Yes | Adds the `mooncakes` preset source and sets it as `default_source` |
| `registry.fix_default_source` | Yes | Points `default_source` at the first configured source |
| `registry.enable_default_source` | Yes | Sets `enabled = true` on the default source |
| `registry.init_index` | Yes | Initializes the git repository under `data/index` |
| `registry.enable_smart_http` | Yes | Sets `[server.smart_http] enabled = true` |
| `proxy.set_manifest_url` | Yes | Sets `[proxy.fallback] manifest_url` to `moonrockz/mooncakes-index` |
| `proxy.toolchain_current` | No | Switches `[proxy.fallback] toolchain` to `"current"` when local `moon` is compatible |
| `proxy.configure_scenario_c` | No | Configures Corporate Network Scenario C (`moonrockz` source with `--download-url http://127.0.0.1:9`, `[proxy] enabled = true`, `[proxy.fallback] github = true`) when `download.mooncakes.io` is blocked and GitHub is reachable |
| `client.write_config_json` | No | Writes `$MOON_HOME/config.json` in split format pointing at your local registry (backing up any invalid file to `config.json.bak`) |

## Example Output

Plain text (`--no-interactive` or piped output):

```text
✓ MoonBit Client
  ✓ moon 0.1.20261126 (ccd306a 2026-11-26) (/Users/you/.moon/bin/moon)
  ✓ moonx available (/Users/you/.moon/bin/moonx)
  ✓ /Users/you/.moon/config.json configured (index: http://127.0.0.1:8080/git/index, download: http://127.0.0.1:8080)

✓ Registry & Sources
  ✓ /var/lib/moonbit-proxy/registry.toml is valid (registry "moonbit-proxy")
  ✓ Default source "moonrockz" (index: https://github.com/moonrockz/mooncakes-index.git, download: http://127.0.0.1:9)
  ✓ Git index ready at /var/lib/moonbit-proxy/data/index (HEAD 8b6fc16a91)
  ✓ Smart HTTP ready (/usr/libexec/git-core/git-http-backend)

✓ Proxy & Fallbacks
  ✓ Proxy mode enabled (index refresh: 10m, symbols max age: 1d)
  ✓ Fallbacks ready (github; toolchain = "current")
  ✓ GITHUB_TOKEN is set for GitHub tag downloads

! Connectivity & Upstream Probes
  ✓ mooncakes.io git index is reachable (HTTP 200)
  ! download.mooncakes.io returned HTTP 403 Forbidden (likely blocked by a corporate web gateway)
    hint: Scenario C is already configured in registry.toml; zips will be rebuilt from GitHub tags.
  ✓ GitHub API is reachable (rate limit: 4998/5000 remaining)
  ✓ Local registry server at http://127.0.0.1:8080 is running and serving the git index

Summary: 0 errors, 1 warnings, 10 passed
```

## Exit Codes

| Exit code | Meaning |
|-----------|---------|
| `0` | No errors remain (warnings and neutral items allowed) |
| `1` | One or more errors remain after running checks (and any applied fixes) |

## Related

- [Getting Started]({{ site.baseurl }}/getting-started)
- [Caching Proxy]({{ site.baseurl }}/recipes/proxy-mode)
- [Corporate Network]({{ site.baseurl }}/recipes/proxy-corporate)
