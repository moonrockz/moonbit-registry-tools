/**
 * Tests for CLI commands
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import pkg from "../../package.json" with { type: "json" };

describe("CLI Commands", () => {
  let tempDir: string;
  const cliPath = join(import.meta.dir, "../../src/index.ts");

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "moonbit-cli-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("moonbit-registry --help", () => {
    it("should show help message", async () => {
      const result = await $`bun ${cliPath} --help`.text();

      expect(result).toContain("moonbit-registry");
      expect(result).toContain("init");
      expect(result).toContain("mirror");
      expect(result).toContain("serve");
      expect(result).toContain("config");
      expect(result).toContain("sync");
      expect(result).toContain("update");
      expect(result).toContain("doctor");
    });
  });

  describe("moonbit-registry --version", () => {
    it("should print the version of package.json", async () => {
      const result = await $`bun ${cliPath} --version`.text();

      expect(result.trim()).toBe(pkg.version);
    });
  });

  describe("proxy options", () => {
    it("should offer --proxy on serve and --proxy and --prebuild on mirror", async () => {
      const serveHelp = await $`bun ${cliPath} serve --help`.text();
      expect(serveHelp).toContain("--proxy");

      const mirrorHelp = await $`bun ${cliPath} mirror --help`.text();
      expect(mirrorHelp).toContain("--proxy");
      expect(mirrorHelp).toContain("--prebuild");
    });
  });

  describe("moonbit-registry init", () => {
    it("should initialize a new registry", async () => {
      const registryDir = join(tempDir, "my-registry");

      await $`bun ${cliPath} init ${registryDir}`.quiet();

      // Check config file was created
      expect(existsSync(join(registryDir, "registry.toml"))).toBe(true);

      // Check data directories were created
      expect(existsSync(join(registryDir, "data", "index", ".git"))).toBe(true);
    });

    it("should accept --name option", async () => {
      const registryDir = join(tempDir, "named-registry");

      await $`bun ${cliPath} init ${registryDir} --name my-custom-name`.quiet();

      const configContent = await readFile(join(registryDir, "registry.toml"), "utf-8");
      expect(configContent).toContain('name = "my-custom-name"');
    });
  });

  describe("moonbit-registry config", () => {
    it("should show all config when no args", async () => {
      const registryDir = join(tempDir, "config-test");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      const result = await $`bun ${cliPath} config -d ${registryDir}`.text();

      expect(result).toContain("[registry]");
      expect(result).toContain("[server]");
      expect(result).toContain("port");
    });

    it("should show specific config value", async () => {
      const registryDir = join(tempDir, "config-test2");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      const result = await $`bun ${cliPath} config server.port -d ${registryDir}`.text();

      expect(result).toContain("server.port = 8080");
    });

    it("should set config value", async () => {
      const registryDir = join(tempDir, "config-test3");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      await $`bun ${cliPath} config server.port 9000 -d ${registryDir}`.quiet();

      const configContent = await readFile(join(registryDir, "registry.toml"), "utf-8");
      expect(configContent).toContain("port = 9000");
    });

    it("should create missing nested tables such as [proxy.fallback]", async () => {
      const registryDir = join(tempDir, "config-fallback");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      await $`bun ${cliPath} config proxy.enabled true -d ${registryDir}`.quiet();
      await $`bun ${cliPath} config proxy.fallback.github true -d ${registryDir}`.quiet();
      await $`bun ${cliPath} config proxy.fallback.toolchain current -d ${registryDir}`.quiet();

      const configContent = await readFile(join(registryDir, "registry.toml"), "utf-8");
      expect(configContent).toContain("[proxy.fallback]");
      expect(configContent).toContain("github = true");
      expect(configContent).toContain('toolchain = "current"');

      const readBack =
        await $`bun ${cliPath} config proxy.fallback.github -d ${registryDir}`.text();
      expect(readBack).toContain("proxy.fallback.github = true");
    });

    it("should reject unknown keys and invalid values without corrupting registry.toml", async () => {
      const registryDir = join(tempDir, "config-invalid");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      const unknown = await $`bun ${cliPath} config proxy.fallback.typo true -d ${registryDir}`
        .quiet()
        .nothrow();
      expect(unknown.exitCode).toBe(1);

      const badToolchain =
        await $`bun ${cliPath} config proxy.fallback.toolchain bogus -d ${registryDir}`
          .quiet()
          .nothrow();
      expect(badToolchain.exitCode).toBe(1);

      const configContent = await readFile(join(registryDir, "registry.toml"), "utf-8");
      expect(configContent).not.toContain("typo");
      expect(configContent).not.toContain("bogus");
    });
  });

  describe("moonbit-registry doctor", () => {
    it("should output a valid JSON report in --offline --json mode", async () => {
      const registryDir = join(tempDir, "doctor-json");
      await $`bun ${cliPath} init ${registryDir}`.quiet();

      const result = await $`bun ${cliPath} doctor -d ${registryDir} --offline --json`.text();
      const report = JSON.parse(result);

      expect(report.schema_version).toBe(1);
      expect(report.sections.map((s: { id: string }) => s.id)).toEqual([
        "client",
        "registry",
        "proxy",
        "network",
      ]);
      expect(report.summary.errors).toBe(0);
    });

    it("should apply safe automatic fixes with --fix --no-interactive", async () => {
      const registryDir = join(tempDir, "doctor-fix");
      await $`bun ${cliPath} init ${registryDir}`.quiet();
      await $`bun ${cliPath} config server.smart_http.enabled false -d ${registryDir}`.quiet();

      const before = await $`bun ${cliPath} doctor -d ${registryDir} --offline --no-interactive`
        .quiet()
        .nothrow();
      expect(before.exitCode).toBe(1);
      expect(before.stdout.toString()).toContain("Git Smart HTTP is disabled");

      const fixed =
        await $`bun ${cliPath} doctor -d ${registryDir} --offline --fix --no-interactive`.text();
      expect(fixed).toContain("Applied fixes:");
      expect(fixed).toContain("registry.enable_smart_http");
      expect(fixed).toContain("Summary: 0 errors");

      const configContent = await readFile(join(registryDir, "registry.toml"), "utf-8");
      expect(configContent).toContain("[server.smart_http]\nenabled = true");
    });

    it("should keep stdout valid JSON when --json --fix initializes a missing index", async () => {
      const registryDir = join(tempDir, "doctor-json-fix");
      await $`bun ${cliPath} init ${registryDir}`.quiet();
      await rm(join(registryDir, "data", "index"), { recursive: true, force: true });

      const result = await $`bun ${cliPath} doctor -d ${registryDir} --offline --json --fix`.text();
      const report = JSON.parse(result);
      expect(report.schema_version).toBe(1);
      expect(report.fixes_applied.some((f: { id: string }) => f.id === "registry.init_index")).toBe(
        true,
      );
    });
  });

  describe("moonbit-registry update", () => {
    it("should show help for update command", async () => {
      const result = await $`bun ${cliPath} update --help`.text();

      expect(result).toContain("Update local moon package index");
      expect(result).toContain("--registry");
      expect(result).toContain("--mooncakes");
    });

    it("should error when no registry URL and no config", async () => {
      const result = await $`bun ${cliPath} update -d ${tempDir}`.quiet().nothrow();

      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("No registry URL specified");
    });

    it("should use base_url from registry config", async () => {
      const registryDir = join(tempDir, "update-test");
      await $`bun ${cliPath} init ${registryDir}`.quiet();
      await $`bun ${cliPath} config server.base_url http://localhost:9999 -d ${registryDir}`.quiet();

      // This will fail because server isn't running, but we can check the URL was picked up
      const result = await $`bun ${cliPath} update -d ${registryDir}`.quiet().nothrow();

      // Either moon is not installed or server not running - both are expected
      const output = result.stdout.toString() + result.stderr.toString();
      expect(
        output.includes("http://localhost:9999") || output.includes("moon CLI not found"),
      ).toBe(true);
    });

    it("should use mooncakes.io when --mooncakes flag is set", async () => {
      const result = await $`bun ${cliPath} update --mooncakes`.quiet().nothrow();

      // Either succeeds or fails (if moon not installed), but should use mooncakes.io URL
      const output = result.stdout.toString() + result.stderr.toString();
      expect(output.includes("https://mooncakes.io") || output.includes("moon CLI not found")).toBe(
        true,
      );
    });
  });

  describe("manifest", () => {
    const fixtures = join(import.meta.dir, "..", "fixtures", "zips");

    it("should print the manifest line of a zip", async () => {
      const zip = join(fixtures, "tiny-published.zip");
      const line = JSON.parse(await $`bun ${cliPath} manifest ${zip}`.text());
      expect(line.checksum).toBe(
        "b108889bdf53eafd4ebda4825571b304199c318f36c442caa9fa63b666daf94d",
      );
      expect(line.entries[0].path).toBe("README.md");
      expect(typeof line.content_digest).toBe("string");
    });

    it("should build missing manifest lines for an index directory", async () => {
      const zip = new Uint8Array(await readFile(join(fixtures, "tiny-published.zip")));
      const checksum = new Bun.CryptoHasher("sha256").update(zip).digest("hex");
      const server = Bun.serve({
        port: 0,
        fetch: (request) =>
          new URL(request.url).pathname === "/user/alice/tiny/0.1.0.zip"
            ? new Response(zip)
            : new Response("Not found", { status: 404 }),
      });
      try {
        const index = join(tempDir, "index");
        await $`mkdir -p ${join(index, "user", "alice")}`;
        await Bun.write(
          join(index, "user", "alice", "tiny.index"),
          `${JSON.stringify({ name: "alice/tiny", version: "0.1.0", checksum, deps: {} })}\n`,
        );
        const url = `http://localhost:${server.port}`;
        const first = await $`bun ${cliPath} manifest build --index ${index} --download-url ${url}`
          .nothrow()
          .quiet();
        expect(first.exitCode).toBe(0);
        expect(first.stdout.toString()).toContain("1 added");
        const path = join(index, "manifests", "user", "alice", "tiny.manifest");
        const lines = (await readFile(path, "utf8")).trim().split("\n");
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]).checksum).toBe(checksum);

        const second = await $`bun ${cliPath} manifest build --index ${index} --download-url ${url}`
          .nothrow()
          .quiet();
        expect(second.stdout.toString()).toContain("0 added, 1 already present");
      } finally {
        server.stop(true);
      }
    });
  });
});
