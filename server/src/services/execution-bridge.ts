import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AI_GATEWAY_BRIDGE_EXECUTION_CAPABILITY,
  AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
  AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES,
  type AiGatewayBridgeClientFrame,
  type AiGatewayBridgeRunErrorFrame,
  type AiGatewayBridgeRunExitFrame,
  type AiGatewayBridgeRunFinishedFrame,
  type AiGatewayBridgeRunLogFrame,
  type AiGatewayBridgeRunOutputChunkFrame,
} from "@paperclipai/shared";
import { sha256File } from "@paperclipai/adapter-utils/workspace-archive";
import { logger } from "../middleware/logger.js";
import {
  findAiGatewayBridgeSessionByConnectionId,
  getAiGatewayBridgeSession,
  onAiGatewayBridgeSessionClosed,
  sendBridgeFrame,
  touchAiGatewayBridgeSession,
  type AiGatewayBridgeSession,
} from "./ai-gateway-bridge.js";

export type ExecutionBridgeErrorCode =
  | "execution_bridge_offline"
  | "execution_bridge_not_enabled"
  | "execution_bridge_aborted"
  | "execution_bridge_timeout"
  | "execution_bridge_protocol_error"
  | "execution_bridge_workspace_corrupt"
  | "execution_bridge_failed";

export class ExecutionBridgeError extends Error {
  constructor(
    message: string,
    readonly code: ExecutionBridgeErrorCode,
  ) {
    super(message);
    this.name = "ExecutionBridgeError";
  }
}

export interface ExecutionBridgeRunInput {
  connectionId: string;
  mode: "acp" | "shell";
  command: string;
  args?: string[];
  prompt: string;
  env?: Record<string, string>;
  workspaceArchivePath: string;
  workspaceBytes: number;
  workspaceSha256: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface ExecutionBridgeOutputArchive {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  dispose(): Promise<void>;
}

export interface ExecutionBridgeRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorMessage: string | null;
  outputArchive: ExecutionBridgeOutputArchive;
}

export interface ExecutionBridgeStatus {
  connectionId: string;
  online: boolean;
  executionEnabled: boolean;
  activeRunId: string | null;
}

type RunClientFrame =
  | AiGatewayBridgeRunLogFrame
  | AiGatewayBridgeRunExitFrame
  | AiGatewayBridgeRunOutputChunkFrame
  | AiGatewayBridgeRunFinishedFrame
  | AiGatewayBridgeRunErrorFrame;

const SOCKET_OPEN = 1;
const WATCHDOG_GRACE_MS = 10 * 60 * 1000;
const MAX_OUTBOUND_BUFFER_BYTES = 32 * 1024 * 1024;

const activeRuns = new Map<string, ExecutionBridgeRun>();
const activeByBridge = new Map<string, ExecutionBridgeRun>();
const bridgeChains = new Map<string, Promise<void>>();

export function handleExecutionBridgeClientFrame(
  session: AiGatewayBridgeSession,
  frame: AiGatewayBridgeClientFrame,
): void {
  if (!("runId" in frame)) return;
  touchAiGatewayBridgeSession(session);
  const run = activeRuns.get(frame.runId);
  if (!run || run.bridgeId !== session.bridgeId) return;
  run.handleFrame(frame);
}

export function getExecutionBridgeStatus(
  connectionId: string,
): ExecutionBridgeStatus {
  const session = findAiGatewayBridgeSessionByConnectionId(connectionId);
  if (!session || session.socket.readyState !== SOCKET_OPEN) {
    return {
      connectionId,
      online: false,
      executionEnabled: false,
      activeRunId: null,
    };
  }
  return {
    connectionId,
    online: true,
    executionEnabled: session.capabilities.includes(
      AI_GATEWAY_BRIDGE_EXECUTION_CAPABILITY,
    ),
    activeRunId: activeByBridge.get(session.bridgeId)?.runId ?? null,
  };
}

export async function startExecutionBridgeRun(
  input: ExecutionBridgeRunInput,
): Promise<ExecutionBridgeRunResult> {
  const session = findAiGatewayBridgeSessionByConnectionId(input.connectionId);
  if (!session || session.socket.readyState !== SOCKET_OPEN) {
    throw new ExecutionBridgeError(
      "The local gateway is not connected. Start `paperclipai gateway serve` on the gateway machine.",
      "execution_bridge_offline",
    );
  }
  if (
    !session.capabilities.includes(AI_GATEWAY_BRIDGE_EXECUTION_CAPABILITY)
  ) {
    throw new ExecutionBridgeError(
      "The local gateway is connected but execution is disabled. Restart it with --enable-execution.",
      "execution_bridge_not_enabled",
    );
  }
  if (input.signal?.aborted) {
    throw abortError();
  }
  return withBridgeSlot(session.bridgeId, input.signal, () =>
    executeRun(session, input),
  );
}

async function executeRun(
  session: AiGatewayBridgeSession,
  input: ExecutionBridgeRunInput,
): Promise<ExecutionBridgeRunResult> {
  const current = getAiGatewayBridgeSession(session.bridgeId);
  if (current !== session || session.socket.readyState !== SOCKET_OPEN) {
    throw new ExecutionBridgeError(
      "The local gateway disconnected before the run started.",
      "execution_bridge_offline",
    );
  }
  const archiveStat = await fsp
    .stat(input.workspaceArchivePath)
    .catch(() => null);
  if (!archiveStat || archiveStat.size !== input.workspaceBytes) {
    throw new ExecutionBridgeError(
      "The workspace archive changed after it was captured.",
      "execution_bridge_workspace_corrupt",
    );
  }
  const scratchDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), "paperclip-execution-bridge-"),
  );
  try {
    const run = new ExecutionBridgeRun(session, input, scratchDir);
    return await run.done;
  } catch (err) {
    await fsp.rm(scratchDir, { recursive: true, force: true });
    throw err;
  }
}

class ExecutionBridgeRun {
  readonly runId = randomUUID();
  readonly bridgeId: string;
  readonly done: Promise<ExecutionBridgeRunResult>;
  private readonly input: ExecutionBridgeRunInput;
  private readonly session: AiGatewayBridgeSession;
  private readonly scratchDir: string;
  private readonly outputPath: string;
  private readonly outputStream: fs.WriteStream;
  private outputBytes = 0;
  private outputPaused = false;
  private queuedOutput: Buffer[] = [];
  private exitInfo: {
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    errorMessage: string | null;
  } | null = null;
  private settled = false;
  private readonly watchdog: NodeJS.Timeout;
  private abortListener: (() => void) | null = null;
  private resolveDone!: (value: ExecutionBridgeRunResult) => void;
  private rejectDone!: (reason: unknown) => void;

  constructor(
    session: AiGatewayBridgeSession,
    input: ExecutionBridgeRunInput,
    scratchDir: string,
  ) {
    this.session = session;
    this.input = input;
    this.bridgeId = session.bridgeId;
    this.scratchDir = scratchDir;
    this.outputPath = path.join(scratchDir, "workspace.tar.gz");
    this.done = new Promise<ExecutionBridgeRunResult>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    activeRuns.set(this.runId, this);
    activeByBridge.set(this.bridgeId, this);
    this.outputStream = fs.createWriteStream(this.outputPath);
    this.outputStream.on("error", (err) => {
      this.fail(
        new ExecutionBridgeError(
          `Could not store the returned workspace: ${err.message}`,
          "execution_bridge_failed",
        ),
      );
    });
    this.watchdog = setTimeout(() => {
      this.cancelAndFail(
        new ExecutionBridgeError(
          "The local gateway did not finish the run in time.",
          "execution_bridge_timeout",
        ),
      );
    }, input.timeoutMs + WATCHDOG_GRACE_MS);
    this.watchdog.unref?.();
    if (input.signal) {
      const onAbort = () => {
        this.cancelAndFail(
          new ExecutionBridgeError(
            "The run was cancelled before the local gateway finished.",
            "execution_bridge_aborted",
          ),
        );
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      this.abortListener = onAbort;
    }
    if (!sendBridgeFrame(session, {
      type: "run-start",
      runId: this.runId,
      mode: input.mode,
      command: input.command,
      args: input.args ?? [],
      prompt: input.prompt,
      env: input.env ?? {},
      workspaceBytes: input.workspaceBytes,
      workspaceSha256: input.workspaceSha256,
      timeoutMs: input.timeoutMs,
    })) {
      this.fail(
        new ExecutionBridgeError(
          "The local gateway connection is unavailable.",
          "execution_bridge_offline",
        ),
      );
      return;
    }
    void this.streamInput();
  }

  handleFrame(frame: RunClientFrame): void {
    if (this.settled) return;
    switch (frame.type) {
      case "run-log":
        this.emitLog(frame);
        return;
      case "run-exit":
        this.exitInfo = {
          exitCode: frame.exitCode,
          signal: frame.signal,
          timedOut: frame.timedOut,
          errorMessage: frame.errorMessage ?? null,
        };
        return;
      case "run-output-chunk":
        this.appendOutput(Buffer.from(frame.data, "base64"));
        return;
      case "run-finished":
        void this.finish(frame);
        return;
      case "run-error":
        this.fail(
          new ExecutionBridgeError(
            `The local gateway failed the run: ${frame.message}`,
            "execution_bridge_failed",
          ),
        );
        return;
    }
  }

  sessionDisconnected(): void {
    this.fail(
      new ExecutionBridgeError(
        "The local gateway disconnected during the run.",
        "execution_bridge_offline",
      ),
    );
  }

  private emitLog(frame: AiGatewayBridgeRunLogFrame): void {
    if (!this.input.onLog) return;
    try {
      this.input.onLog(
        frame.stream,
        Buffer.from(frame.data, "base64").toString("utf8"),
      );
    } catch (err) {
      logger.warn({ err, runId: this.runId }, "execution bridge log handler failed");
    }
  }

  private appendOutput(chunk: Buffer): void {
    this.outputBytes += chunk.length;
    if (this.outputBytes > AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES) {
      this.cancelAndFail(
        new ExecutionBridgeError(
          "The local gateway returned an oversized workspace.",
          "execution_bridge_protocol_error",
        ),
      );
      return;
    }
    if (this.outputPaused) {
      this.queuedOutput.push(chunk);
      return;
    }
    this.writeOutput(chunk);
  }

  private writeOutput(chunk: Buffer): void {
    if (this.outputStream.write(chunk)) return;
    this.outputPaused = true;
    this.outputStream.once("drain", () => {
      this.outputPaused = false;
      this.flushOutput();
    });
  }

  private flushOutput(): void {
    while (!this.outputPaused && this.queuedOutput.length) {
      const next = this.queuedOutput.shift()!;
      this.writeOutput(next);
    }
  }

  private async streamInput(): Promise<void> {
    try {
      const stream = fs.createReadStream(this.input.workspaceArchivePath, {
        highWaterMark: AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
      });
      let seq = 0;
      for await (const chunk of stream) {
        if (this.settled) {
          stream.destroy();
          return;
        }
        await this.waitForSocketRoom();
        if (this.settled) {
          stream.destroy();
          return;
        }
        if (
          !sendBridgeFrame(this.session, {
            type: "run-input-chunk",
            runId: this.runId,
            seq: seq++,
            data: (chunk as Buffer).toString("base64"),
          })
        ) {
          throw new ExecutionBridgeError(
            "The local gateway disconnected while sending the workspace.",
            "execution_bridge_offline",
          );
        }
      }
    } catch (err) {
      if (!this.settled) this.fail(err);
    }
  }

  private async waitForSocketRoom(): Promise<void> {
    while (!this.settled) {
      if (this.session.socket.readyState !== SOCKET_OPEN) {
        throw new ExecutionBridgeError(
          "The local gateway disconnected while sending the workspace.",
          "execution_bridge_offline",
        );
      }
      const buffered = this.session.socket.bufferedAmount ?? 0;
      if (buffered <= MAX_OUTBOUND_BUFFER_BYTES) return;
      await sleep(25);
    }
  }

  private async finish(frame: AiGatewayBridgeRunFinishedFrame): Promise<void> {
    if (this.settled) return;
    try {
      if (!this.exitInfo) {
        throw new ExecutionBridgeError(
          "The local gateway finished without reporting the process exit.",
          "execution_bridge_protocol_error",
        );
      }
      if (this.outputBytes !== frame.workspaceBytes) {
        throw new ExecutionBridgeError(
          `The local gateway returned ${frame.workspaceBytes} workspace bytes but sent ${this.outputBytes}.`,
          "execution_bridge_workspace_corrupt",
        );
      }
      await this.endOutputStream();
      const stat = await fsp.stat(this.outputPath).catch(() => null);
      if (!stat || stat.size !== frame.workspaceBytes) {
        throw new ExecutionBridgeError(
          "The returned workspace archive is incomplete.",
          "execution_bridge_workspace_corrupt",
        );
      }
      const sha256 = await sha256File(this.outputPath);
      if (sha256 !== frame.workspaceSha256) {
        throw new ExecutionBridgeError(
          "The returned workspace archive failed its checksum.",
          "execution_bridge_workspace_corrupt",
        );
      }
      this.complete({
        exitCode: this.exitInfo.exitCode,
        signal: this.exitInfo.signal,
        timedOut: this.exitInfo.timedOut,
        errorMessage: this.exitInfo.errorMessage,
        outputArchive: {
          path: this.outputPath,
          bytes: stat.size,
          sha256,
          dispose: () => fsp.rm(this.scratchDir, { recursive: true, force: true }),
        },
      });
    } catch (err) {
      this.fail(err);
    }
  }

  private endOutputStream(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.outputStream.once("error", onError);
      this.outputStream.end(() => {
        this.outputStream.off("error", onError);
        resolve();
      });
    });
  }

  private cancelAndFail(err: ExecutionBridgeError): void {
    if (this.settled) return;
    sendBridgeFrame(this.session, {
      type: "run-cancel",
      runId: this.runId,
      reason: err.message.slice(0, 512),
    });
    this.fail(err);
  }

  private fail(err: unknown): void {
    if (this.settled) return;
    this.settled = true;
    this.teardown();
    this.outputStream.destroy();
    void fsp.rm(this.scratchDir, { recursive: true, force: true });
    this.rejectDone(
      err instanceof Error
        ? err
        : new ExecutionBridgeError(
            String(err),
            "execution_bridge_failed",
          ),
    );
  }

  private complete(result: ExecutionBridgeRunResult): void {
    if (this.settled) return;
    this.settled = true;
    this.teardown();
    this.resolveDone(result);
  }

  private teardown(): void {
    clearTimeout(this.watchdog);
    if (this.abortListener && this.input.signal) {
      this.input.signal.removeEventListener("abort", this.abortListener);
    }
    this.abortListener = null;
    if (activeRuns.get(this.runId) === this) activeRuns.delete(this.runId);
    if (activeByBridge.get(this.bridgeId) === this) {
      activeByBridge.delete(this.bridgeId);
    }
  }
}

function abortError(): ExecutionBridgeError {
  return new ExecutionBridgeError(
    "The run was cancelled.",
    "execution_bridge_aborted",
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withBridgeSlot<T>(
  bridgeId: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const previous = bridgeChains.get(bridgeId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = previous.then(
    () => gate,
    () => gate,
  );
  bridgeChains.set(bridgeId, chain);
  try {
    await waitForSlot(previous, signal);
    if (signal?.aborted) throw abortError();
    return await task();
  } finally {
    release();
    if (bridgeChains.get(bridgeId) === chain) bridgeChains.delete(bridgeId);
  }
}

function waitForSlot(
  previous: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const settledPrevious = previous.then(
    () => undefined,
    () => undefined,
  );
  if (!signal) return settledPrevious;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void settledPrevious.then(() => {
      cleanup();
      resolve();
    });
  });
}

onAiGatewayBridgeSessionClosed((session) => {
  for (const run of [...activeRuns.values()]) {
    if (run.bridgeId === session.bridgeId) run.sessionDisconnected();
  }
});
