import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { asRecord } from "./util";

export const openCodeRule = (action: string, resource: string, effect: "allow" | "deny") => ({ action, resource, effect });

/** Shared by turns and model discovery. Only a turn adds the kernel MCP to the allowlist. */
export function openCodeIsolation(server?: string) {
  return [
    openCodeRule("mcp.use", "*", "deny"),
    ...(server ? [openCodeRule("mcp.use", server, "allow")] : []),
    openCodeRule("plugin.use", "*", "deny"),
  ];
}

const PROVIDER_KEYS = ["providers", "provider", "model", "small_model", "enabled_providers", "disabled_providers", "websearch"];
const PROVIDER_ACTIONS = ["provider.use", "integration.use", "integration.connect", "websearch.use"];

function providerPolicies(value: unknown) {
  return Array.isArray(value) ? value.filter((entry: unknown) => {
    const { action, resource } = asRecord(entry);
    return typeof action === "string" && PROVIDER_ACTIONS.includes(action) &&
      // Legacy versions of integration.use used these prefixes for extensions, not provider access.
      !(action === "integration.use" && typeof resource === "string" && /^(?:mcp|plugin|skill):/.test(resource));
  }) : [];
}

function providerConfig(path: string): Record<string, unknown> | undefined {
  let source: string;
  try { source = readFileSync(path, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }

  const errors: ParseError[] = [];
  const doc = asRecord(parse(source, errors, { allowTrailingComma: true, allowEmptyContent: true }));
  if (errors.length) throw new Error(`Cannot read OpenCode provider settings: invalid JSONC in ${path}`);
  const copy = Object.fromEntries(PROVIDER_KEYS.filter((key) => key in doc).map((key) => [key, doc[key]]));
  const policies = [...providerPolicies(asRecord(doc["experimental"])["policies"]), ...providerPolicies(doc["policies"])];
  if (policies.length) copy["policies"] = policies;
  return Object.keys(copy).length > 0 ? copy : undefined;
}

/**
 * Global OpenCode policies outrank OPENCODE_CONFIG, even when the overlay says to deny all MCPs. Use a private
 * config directory and project opt-out instead. Project AGENTS.md stays readable, but is no longer auto-injected.
 * Only carry over provider settings; leave accounts, model cache and native session data at their normal XDG paths.
 */
export function openCodeConfigEnv(file: string, cwd: string, env: Readonly<Record<string, string>> = {}) {
  const configDir = join(dirname(file), "config");
  const home = env["HOME"] || homedir();
  const sourceDir = join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "opencode");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const copy = providerConfig(join(sourceDir, name));
    if (copy) {
      // Keep native {env:…} references intact. Rebase relative {file:…} references without reading the secret they name.
      const text = JSON.stringify(copy, (_, value: unknown) => typeof value === "string"
        ? value.replace(/\{file:([^}]+)\}/g, (_match, path: string) =>
          `{file:${path.startsWith("~/") ? join(home, path.slice(2)) : resolve(sourceDir, path)}}`)
        : value);
      writeFileSync(join(configDir, name), text, { mode: 0o600 });
    }
  }
  return {
    OPENCODE_CONFIG: file, OPENCODE_CONFIG_DIR: configDir, OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    // V2 uses PWD to locate the session and the tools' default directory, not just the process cwd.
    PWD: cwd,
  };
}
