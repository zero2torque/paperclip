import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  AI_GATEWAY_BRIDGE_EXECUTION_LOG_CHUNK_BYTES,
  AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
  AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES,
  type AiGatewayBridgeClientFrame,
  type AiGatewayBridgeRunCancelFrame,
  type AiGatewayBridgeRunInputChunkFrame,
  type AiGatewayBridgeRunStartFrame,
} from "@paperclipai/shared";
import {
  createWorkspaceArchive,
  extractWorkspaceArchive,
  sha256File,
} from "@paperclipai/adapter-utils/workspace-archive";
import { GatewayAcpSession } from "./acp-session.js";

const INPUT_TIMEOUT_GRACE_MS = 60_000;
const MAX_INLINE_PROMPT_ENV_CHARS = 100_000;
const SIGKILL_AFTER_MS = 5_000;

export interface ExecutionRunnerOptions {
  stateDir: string;
  keepWorkspaces: boolean;
  sendFrame: (frame: AiGatewayBridgeClientFrame) => boolean;
  onNotice: (message: string) => void;
}

interface ExecutionResultInfo {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorMessage?: string;
}

/**
 * Runs workspace executions requested by the Paperclip server over the same
 * outbound gateway bridge that proxies model traffic. One run at a time; the
 * server serializes runs per bridge, so a second start is a protocol error.
 */
export class ExecutionRunner {
  private readonly options: ExecutionRunnerOptions;
  private active: ActiveExecutionRun | null = null;
  private closed = false;

  constructor(options: ExecutionRunnerOptions) {
    this.options = options;
  }

  handleRunStart(frame: AiGatewayBridgeRunStartFrame): void {
    if (this.closed) {
      this.reject(frame.runId, "The gateway is shutting down.");
      return;
    }
    if (this.active) {
      this.reject(frame.runId, "The gateway is already running another workspace run.");
      return;
    }
    const run = new ActiveExecutionRun(frame, this.options, () => {
      if (this.active === run) this.active = null;
    });
    this.active = run;
    this.options.onNotice(
      `Execution run ${frame.runId} started (${frame.mode}, ${frame.workspaceBytes} workspace bytes).`,
    );
    run.start();
  }

  handleRunInputChunk(frame: AiGatewayBridgeRunInputChunkFrame): void {
    if (this.active?.runId !== frame.runId) return;
    void this.active.acceptChunk(frame);
  }

  handleRunCancel(frame: AiGatewayBridgeRunCancelFrame): void {
    if (this.active?.runId !== frame.runId) return;
    this.active.cancel(frame.reason || "Paperclip cancelled the run.");
  }

  handleDisconnect(): void {
    this.active?.cancel("The gateway bridge disconnected.");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.active?.cancel("The gateway is shutting down.");
    await this.active?.waitForCleanup();
  }

  private reject(runId: string, message: string): void {
    this.options.sendFrame({
      type: "run-error",
      runId,
      message,
    });
  }
}

class ActiveExecutionRun {
  readonly runId: string;
  private readonly frame: AiGatewayBridgeRunStartFrame;
  private readonly options: ExecutionRunnerOptions;
  private readonly onFinished: () => void;
  private readonly runDir: string;
  private readonly inputPath: string;
  private readonly workspaceDir: string;
  private inputStream: fs.WriteStream | null = null;
  private inputBytes = 0;
  private nextInputSeq = 0;
  private logSeq = 0;
  private outputSeq = 0;
  private phase: "receiving" | "running" | "finished" = "receiving";
  private readonly controller = new AbortController();
  private child: ChildProcess | null = null;
  private acpSession: GatewayAcpSession | null = null;
  private timer: NodeJS.Timeout | null = null;
  private timedOut = false;
  private cancelReason: string | null = null;
  private done = false;
  private cleanupPromise: Promise<void> | null = null;

  constructor(
    frame: AiGatewayBridgeRunStartFrame,
    options: ExecutionRunnerOptions,
    onFinished: () => void,
  ) {
    this.runId = frame.runId;
    this.frame = frame;
    this.options = options;
    this.onFinished = onFinished;
    this.runDir = path.join(options.stateDir, "runs", frame.runId);
    this.inputPath = path.join(this.runDir, "workspace-in.tar.gz");
    this.workspaceDir = path.join(this.runDir, "workspace");
  }

  start(): void {
    try {
      fs.mkdirSync(this.runDir, { recursive: true });
    } catch (err) {
      void this.fail(
        `Could not create the run directory: ${toErrorMessage(err)}`,
      );
      return;
    }
    this.inputStream = fs.createWriteStream(this.inputPath);
    this.inputStream.on("error", (err) => {
      void this.fail(`Could not store the incoming workspace: ${err.message}`);
    });
    const waitMs = this.frame.timeoutMs + INPUT_TIMEOUT_GRACE_MS;
    this.timer = setTimeout(() => {
      void this.fail("The workspace transfer did not finish in time.");
    }, waitMs);
    this.timer.unref?.();
    if (this.frame.workspaceBytes === 0) {
      void this.beginExecution();
    }
  }

  async acceptChunk(frame: AiGatewayBridgeRunInputChunkFrame): Promise<void> {
    if (this.done || this.phase !== "receiving") return;
    if (frame.seq !== this.nextInputSeq) {
      await this.fail("Workspace chunks arrived out of order.");
      return;
    }
    const chunk = Buffer.from(frame.data, "base64");
    this.nextInputSeq += 1;
    this.inputBytes += chunk.length;
    if (this.inputBytes > this.frame.workspaceBytes) {
      await this.fail("The workspace transfer exceeded its declared size.");
      return;
    }
    this.inputStream?.write(chunk);
    if (this.inputBytes === this.frame.workspaceBytes) {
      await this.beginExecution();
    }
  }

  cancel(reason: string): void {
    if (this.done) return;
    this.cancelReason = reason;
    this.controller.abort();
    this.killChild();
    if (this.phase === "receiving") {
      void this.fail(reason);
    }
  }

  async waitForCleanup(): Promise<void> {
    if (this.cleanupPromise) await this.cleanupPromise;
  }

  private async beginExecution(): Promise<void> {
    if (this.done || this.phase !== "receiving") return;
    this.phase = "running";
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.cancelReason) {
      await this.fail(this.cancelReason);
      return;
    }
    try {
      await this.endInputStream();
      const sha256 = await sha256File(this.inputPath);
      if (sha256 !== this.frame.workspaceSha256) {
        await this.fail("The incoming workspace failed its checksum.");
        return;
      }
      await extractWorkspaceArchive({
        archivePath: this.inputPath,
        bytes: this.frame.workspaceBytes,
        sha256: this.frame.workspaceSha256,
        dir: this.workspaceDir,
      });
    } catch (err) {
      await this.fail(`Could not unpack the workspace: ${toErrorMessage(err)}`);
      return;
    }
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort();
      this.killChild();
    }, this.frame.timeoutMs);
    this.timer.unref?.();

    const result =
      this.frame.mode === "acp"
        ? await this.runAcp()
        : await this.runShell();
    if (this.cancelReason && !this.timedOut) {
      await this.fail(this.cancelReason);
      return;
    }
    await this.finishRun(result);
  }

  private async runAcp(): Promise<ExecutionResultInfo> {
    const session = new GatewayAcpSession({
      sessionKey: `paperclip-exec-${this.runId}`,
      agent: "custom",
      agentCommand: this.frame.command,
      cwd: this.workspaceDir,
      stateDir: path.join(this.runDir, "acp-state"),
      env: { ...this.frame.env },
      onLog: (chunk) => this.sendLog("stderr", chunk),
    });
    this.acpSession = session;
    let turnError: string | null = null;
    try {
      await session.start();
      await session.runTurn({
        prompt: this.frame.prompt,
        onText: async (text) => {
          this.sendLog("stdout", text);
        },
        signal: this.controller.signal,
        timeoutMs: this.frame.timeoutMs,
      });
    } catch (err) {
      turnError = toErrorMessage(err);
    } finally {
      await session.close().catch(() => undefined);
      this.acpSession = null;
    }
    return {
      exitCode: turnError ? 1 : 0,
      signal: null,
      timedOut: this.timedOut,
      errorMessage: this.timedOut
        ? `The run timed out after ${Math.round(this.frame.timeoutMs / 1000)}s.`
        : turnError ?? undefined,
    };
  }

  private async runShell(): Promise<ExecutionResultInfo> {
    const promptFile = path.join(this.runDir, "prompt.md");
    await fsp.writeFile(promptFile, this.frame.prompt, "utf8");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") env[key] = value;
    }
    Object.assign(env, this.frame.env);
    env.PAPERCLIP_PROMPT_FILE = promptFile;
    if (this.frame.prompt.length <= MAX_INLINE_PROMPT_ENV_CHARS) {
      env.PAPERCLIP_PROMPT = this.frame.prompt;
    }
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? "cmd.exe" : "/bin/sh",
      windows ? ["/d", "/s", "/c", this.frame.command] : ["-c", this.frame.command],
      {
        cwd: this.workspaceDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !windows,
      },
    );
    this.child = child;
    child.stdout?.on("data", (data: Buffer) => {
      this.sendLog("stdout", data.toString("utf8"));
    });
    child.stderr?.on("data", (data: Buffer) => {
      this.sendLog("stderr", data.toString("utf8"));
    });
    let spawnError: string | null = null;
    child.on("error", (err) => {
      spawnError = err.message;
    });
    const exit = await new Promise<{ code: number | null; signal: string | null }>(
      (resolve) => {
        child.on("close", (code, signal) => {
          resolve({ code, signal });
        });
      },
    );
    this.child = null;
    return {
      exitCode: exit.code,
      signal: exit.signal,
      timedOut: this.timedOut,
      errorMessage: this.timedOut
        ? `The run timed out after ${Math.round(this.frame.timeoutMs / 1000)}s.`
        : spawnError ?? undefined,
    };
  }

  private async finishRun(result: ExecutionResultInfo): Promise<void> {
    if (this.done) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    let archive: Awaited<ReturnType<typeof createWorkspaceArchive>>;
    try {
      archive = await createWorkspaceArchive({
        dir: this.workspaceDir,
        maxBytes: AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES,
      });
    } catch (err) {
      await this.fail(`Could not archive the changed workspace: ${toErrorMessage(err)}`);
      return;
    }
    try {
      if (!this.send({
        type: "run-exit",
        runId: this.runId,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        ...(result.errorMessage ? { errorMessage: result.errorMessage.slice(0, 4096) } : {}),
      })) {
        return;
      }
      const stream = fs.createReadStream(archive.archivePath, {
        highWaterMark: AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
      });
      for await (const chunk of stream) {
        if (!this.send({
          type: "run-output-chunk",
          runId: this.runId,
          seq: this.outputSeq++,
          data: (chunk as Buffer).toString("base64"),
        })) {
          return;
        }
      }
      this.send({
        type: "run-finished",
        runId: this.runId,
        workspaceBytes: archive.bytes,
        workspaceSha256: archive.sha256,
      });
    } finally {
      await archive.dispose();
      await this.cleanup();
    }
  }

  private async fail(message: string): Promise<void> {
    if (this.done) return;
    this.done = true;
    this.phase = "finished";
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.controller.abort();
    this.killChild();
    await this.acpSession?.close().catch(() => undefined);
    this.acpSession = null;
    this.inputStream?.destroy();
    this.send({
      type: "run-error",
      runId: this.runId,
      message: message.slice(0, 4096),
    });
    this.options.onNotice(`Execution run ${this.runId} failed: ${message}`);
    await this.cleanup();
  }

  private async cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.done = true;
    this.phase = "finished";
    this.onFinished();
    this.cleanupPromise = (async () => {
      if (this.options.keepWorkspaces) {
        this.options.onNotice(
          `Execution run ${this.runId} kept its workspace at ${this.runDir}.`,
        );
        return;
      }
      await fsp.rm(this.runDir, { recursive: true, force: true });
    })();
    return this.cleanupPromise;
  }

  private endInputStream(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stream = this.inputStream;
      if (!stream) {
        resolve();
        return;
      }
      stream.end(() => resolve());
      stream.once("error", reject);
    });
  }

  private killChild(): void {
    const child = this.child;
    if (!child?.pid) return;
    try {
      if (process.platform === "win32") child.kill("SIGTERM");
      else process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* The process may have exited between the signal and this call. */
      }
    }
    const killTimer = setTimeout(() => {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* Already gone. */
      }
    }, SIGKILL_AFTER_MS);
    killTimer.unref?.();
  }

  private sendLog(stream: "stdout" | "stderr", text: string): void {
    if (this.done || !text) return;
    const buffer = Buffer.from(text, "utf8");
    for (
      let offset = 0;
      offset < buffer.length;
      offset += AI_GATEWAY_BRIDGE_EXECUTION_LOG_CHUNK_BYTES
    ) {
      const chunk = buffer.subarray(
        offset,
        Math.min(
          offset + AI_GATEWAY_BRIDGE_EXECUTION_LOG_CHUNK_BYTES,
          buffer.length,
        ),
      );
      if (!this.send({
        type: "run-log",
        runId: this.runId,
        seq: this.logSeq++,
        stream,
        data: chunk.toString("base64"),
      })) {
        return;
      }
    }
  }

  private send(frame: AiGatewayBridgeClientFrame): boolean {
    return this.options.sendFrame(frame);
  }
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
