import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliAdapter, CliCapabilities, CliDriver, CliEvent, DriverIO, LaunchRequest } from "../types";
import { asRecord, contentText, HOST_UNSANDBOXED, str } from "./util";
import { openCodeConfigEnv, openCodeIsolation, openCodeRule as rule } from "./opencode-config";

const AGENT = "ng-runner";
const readActions = ["read", "glob", "grep", "external_directory"];

export function opencodeArgs(req: LaunchRequest): string[] {
  const args = ["run", "--standalone", "--archived", "--format", "json", "--thinking", "--agent", AGENT, "--title", "ng-agents"];
  if (req.model) args.push("--model", req.effort ? `${req.model}#${req.effort}` : req.model);
  if (req.session?.mode === "resume") args.push("--session", req.session.id);
  return [...args, ...req.extraArgs];
}

function isMissingSession(error: unknown): boolean {
  const err = asRecord(error);
  const type = str(err["_tag"] ?? err["type"]) ?? "";
  return /^SessionNotFoundError$|^session[.-](?:not[.-]found|missing)$/i.test(type) ||
    /^Session not found(?::|$)/i.test(str(err["message"]) ?? "");
}

function writeConfig(req: LaunchRequest, file: string) {
  const { serverName, launch } = req.mcp;
  const actions = [
    ...readActions,
    `${serverName}_*`,
    ...(req.caps.web ? ["webfetch", "websearch"] : []),
    // V2 uses one "edit" permission for both native write and edit, and "shell" (not "bash") for commands.
    ...(req.caps.write || req.caps.edit ? ["edit"] : []),
    ...(req.caps.bash ? ["shell"] : []),
  ];
  writeFileSync(file, JSON.stringify({
    mcp: { servers: { [serverName]: {
      type: "local",
      command: [launch.command, ...launch.args],
      environment: launch.env,
      protocol: "legacy",
      codemode: false,
    } } },
    agents: { [AGENT]: {
      mode: "primary",
      system: `${req.system}\n- OpenCode project configuration is disabled. Read applicable AGENTS.md files explicitly before working in a repository.`,
      permissions: [rule("*", "*", "deny"), ...actions.map((a) => rule(a, "*", "allow"))],
    } },
    policies: [
      ...openCodeIsolation(serverName),
      // Hard denials also win over saved per-session approvals. An allow here doesn't bypass agent permissions.
      rule("tool.use", "*", "deny"),
      ...actions.map((a) => rule("tool.use", `${a}:*`, "allow")),
    ],
  }), { mode: 0o600 });
}

function describePermissions(caps: CliCapabilities): string {
  const writes = caps.write || caps.edit ? "; native write/edit enabled together" : "; native write/edit denied";
  const shell = caps.bash ? `; shell enabled, ${HOST_UNSANDBOXED}` : "; shell denied";
  return `opencode: read/glob/grep on host paths, kernel MCP only${caps.web ? ", web fetch/search enabled" : ""}${writes}${shell}.`;
}

export function opencodeAdapter(): CliAdapter {
  return {
    engine: "opencode",
    defaultBin: "opencode",
    defaultModels: { strong: "", fast: "" },
    canFork: false,
    mcpToolName: (server, tool) => `${server}_${tool}`,
    createDriver: (req) => new OpenCodeDriver(req),
    describePermissions,
    readOnlyHowTo: (caps) =>
      `Use read (files or directories), glob and grep on workspace or other host paths. Shell and file changes are denied.${caps.web ? " Native web fetch/search may be available." : ""}`,
  };
}

class OpenCodeDriver implements CliDriver {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly sessionProbe?: NonNullable<CliDriver["sessionProbe"]>;
  readonly #req: LaunchRequest;
  readonly #tools = new Set<string>();
  #sessionId?: string;
  #reason: string | undefined;
  #error?: { kind: string; message: string };

  constructor(req: LaunchRequest) {
    this.#req = req;
    this.argv = [req.bin, ...opencodeArgs(req)];
    if (req.session?.mode === "resume") this.sessionProbe = {
      // V2's run --session creates the given ID if it has disappeared. Check it before sending the resume-only tail.
      argv: [req.bin, "api", "--standalone", "GET", `/api/session/${encodeURIComponent(req.session.id)}`],
      env: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
      timeoutMs: 15_000,
      isMissing(line) {
        try { return isMissingSession(JSON.parse(line)); } catch { return false; }
      },
    };
    const file = join(req.tmpDir, "opencode.json");
    writeConfig(req, file);
    this.env = openCodeConfigEnv(file, req.cwd, req.env);
  }

  start(io: DriverIO): void {
    io.write(this.#req.prompt);
    io.end();
  }

  steer(): boolean { return false; }
  interrupt(): void { /* No stdin control channel. The loop stops the managed process. */ }
  finish(): void { /* stdin was closed at launch. */ }

  onLine(line: string): CliEvent[] {
    let msg: Record<string, unknown>;
    try { msg = asRecord(JSON.parse(line)); } catch { return []; }

    const out: CliEvent[] = [];
    const sessionId = str(msg["sessionID"]);
    if (sessionId && this.#sessionId === undefined) {
      this.#sessionId = sessionId;
      if (this.#req.session?.mode === "resume" && sessionId !== this.#req.session.id) {
        return [{ type: "resume_failed", message: "OpenCode returned a different session on resume" }];
      }
      out.push({ type: "session", sessionId });
    }

    const part = asRecord(msg["part"]);
    switch (msg["type"]) {
      case "text": {
        const text = str(part["text"]);
        if (text?.trim()) out.push({ type: "text", text });
        break;
      }
      case "tool_use": {
        const id = str(part["id"]);
        const name = str(part["tool"]);
        const state = asRecord(part["state"]);
        const status = state["status"];
        if (!id || !name || name.startsWith(`${this.#req.mcp.serverName}_`) || this.#tools.has(id) ||
            (status !== "completed" && status !== "error")) break;
        this.#tools.add(id);
        const exit = asRecord(asRecord(state["metadata"])["metadata"])["exit"];
        const output = contentText(status === "error" ? state["error"] ?? state["output"] : state["output"]);
        out.push(
          { type: "tool_start", id, name, input: state["input"] ?? {} },
          { type: "tool_end", id, name, output: typeof exit === "number" && exit !== 0 ? `${output.trimEnd()}\n[exit code ${exit}]`.trimStart() : output,
            ...(status === "error" || (typeof exit === "number" && exit !== 0) ? { isError: true } : {}) },
        );
        break;
      }
      case "step_start":
        this.#reason = undefined;
        break;
      case "step_finish":
        this.#reason = str(part["reason"]);
        break;
      case "error": {
        const err = asRecord(msg["error"]);
        this.#error = { kind: str(err["type"] ?? err["_tag"]) ?? "", message: str(err["message"] ?? msg["error"]) ?? "OpenCode reported an error" };
        break;
      }
    }
    return out;
  }

  onExit({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }): CliEvent[] {
    if (signal === "SIGTERM" || signal === "SIGINT" || code === 143 || code === 130) {
      return [{ type: "turn_end", ok: false, stopped: true }];
    }
    if (this.#error) {
      const { kind, message } = this.#error;
      if (this.#req.session?.mode === "resume" && isMissingSession({ type: kind, message })) {
        return [{ type: "resume_failed", message }];
      }
      return [{ type: "turn_end", ok: false, error: message }];
    }
    if (this.#reason === "content-filter") return [{ type: "turn_end", ok: false, refused: true }];
    if (code !== 0) return [{ type: "turn_end", ok: false, error: `exited with code ${code ?? signal}` }];
    if (this.#reason === "stop") return [{ type: "turn_end", ok: true }];
    return [{ type: "turn_end", ok: false, error: this.#reason ? `OpenCode stopped at step finish "${this.#reason}"` : "OpenCode exited without a terminal step" }];
  }
}
