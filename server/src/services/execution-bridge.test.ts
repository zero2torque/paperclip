import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aiGatewayBridgeClientFrameSchema,
  aiGatewayBridgeServerFrameSchema,
  type AiGatewayBridgeServerFrame,
} from "@paperclipai/shared";
import {
  createWorkspaceArchive,
  extractWorkspaceArchive,
} from "@paperclipai/adapter-utils/workspace-archive";
import {
  getAiGatewayBridgeSession,
  registerAiGatewayBridgeSession,
  setAiGatewayBridgeCapabilities,
  unregisterAiGatewayBridgeSession,
  type AiGatewayBridgeSession,
  type AiGatewayBridgeSocket,
} from "./ai-gateway-bridge.js";
import {
  ExecutionBridgeError,
  handleExecutionBridgeClientFrame,
  startExecutionBridgeRun,
} from "./execution-bridge.js";

class FakeSocket implements AiGatewayBridgeSocket {
  readyState = 1;
  readonly frames: AiGatewayBridgeServerFrame[] = [];

  send(data: string): void {
    this.frames.push(aiGatewayBridgeServerFrameSchema.parse(JSON.parse(data)));
  }
}

const scratchDirs: string[] = [];
const registered: Array<{ bridgeId: string; socket: FakeSocket }> = [];

async function makeScratch(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function registerBridge(options?: { execution?: boolean }): {
  session: AiGatewayBridgeSession;
  socket: FakeSocket;
  connectionId: string;
} {
  const socket = new FakeSocket();
  const bridgeId = randomUUID();
  const connectionId = randomUUID();
  const session = registerAiGatewayBridgeSession({
    bridgeId,
    connectionId,
    companyId: randomUUID(),
    keyHash: "a".repeat(64),
    protocol: "messages",
    socket,
  });
  if (options?.execution !== false) {
    setAiGatewayBridgeCapabilities(session, ["execution"]);
  }
  registered.push({ bridgeId, socket });
  return { session, socket, connectionId };
}

function sendRunFrame(
  session: AiGatewayBridgeSession,
  frame: Record<string, unknown>,
): void {
  handleExecutionBridgeClientFrame(
    session,
    aiGatewayBridgeClientFrameSchema.parse(frame),
  );
}

afterEach(async () => {
  for (const entry of registered.splice(0)) {
    unregisterAiGatewayBridgeSession(entry.bridgeId, entry.socket);
    expect(getAiGatewayBridgeSession(entry.bridgeId)).toBeNull();
  }
  await Promise.all(
    scratchDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe("execution bridge", () => {
  it("streams a workspace to the gateway and restores the returned workspace", async () => {
    const { session, socket, connectionId } = registerBridge();
    const source = await makeScratch("exec-bridge-source-");
    await fsp.writeFile(path.join(source, "notes.txt"), "original\n");
    const archive = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    const changed = await makeScratch("exec-bridge-changed-");
    await fsp.writeFile(path.join(changed, "notes.txt"), "changed by the agent\n");
    const output = await createWorkspaceArchive({ dir: changed, maxBytes: 10_000_000 });

    try {
      const logs: string[] = [];
      const runPromise = startExecutionBridgeRun({
        connectionId,
        mode: "shell",
        command: "sh -c 'printf \"changed by the agent\\n\" > notes.txt'",
        prompt: "change the notes",
        env: {},
        workspaceArchivePath: archive.archivePath,
        workspaceBytes: archive.bytes,
        workspaceSha256: archive.sha256,
        timeoutMs: 30_000,
        onLog: (_stream, chunk) => logs.push(chunk),
      });

      await waitFor(
        () => socket.frames.some((frame) => frame.type === "run-start"),
        "run-start",
      );
      const start = socket.frames.find((frame) => frame.type === "run-start");
      if (start?.type !== "run-start") throw new Error("missing run-start");
      expect(start.workspaceBytes).toBe(archive.bytes);
      expect(start.workspaceSha256).toBe(archive.sha256);

      await waitFor(
        () =>
          socket.frames
            .filter((frame) => frame.type === "run-input-chunk")
            .reduce((total, frame) => total + Buffer.from((frame as { data: string }).data, "base64").length, 0) ===
          archive.bytes,
        "workspace upload",
      );

      sendRunFrame(session, {
        type: "run-log",
        runId: start.runId,
        seq: 0,
        stream: "stdout",
        data: Buffer.from("agent says hi\n").toString("base64"),
      });
      sendRunFrame(session, {
        type: "run-exit",
        runId: start.runId,
        exitCode: 0,
        signal: null,
        timedOut: false,
      });
      const outputBuffer = await fsp.readFile(output.archivePath);
      sendRunFrame(session, {
        type: "run-output-chunk",
        runId: start.runId,
        seq: 0,
        data: outputBuffer.toString("base64"),
      });
      sendRunFrame(session, {
        type: "run-finished",
        runId: start.runId,
        workspaceBytes: output.bytes,
        workspaceSha256: output.sha256,
      });

      const result = await runPromise;
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(logs.join("")).toContain("agent says hi");
      const target = await makeScratch("exec-bridge-target-");
      await extractWorkspaceArchive({
        archivePath: result.outputArchive.path,
        bytes: result.outputArchive.bytes,
        sha256: result.outputArchive.sha256,
        dir: target,
      });
      expect(await fsp.readFile(path.join(target, "notes.txt"), "utf8")).toBe(
        "changed by the agent\n",
      );
      await result.outputArchive.dispose();
    } finally {
      await archive.dispose();
      await output.dispose();
    }
  });

  it("rejects runs when the gateway is offline or execution is disabled", async () => {
    const source = await makeScratch("exec-bridge-reject-");
    await fsp.writeFile(path.join(source, "a.txt"), "a\n");
    const archive = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    try {
      await expect(
        startExecutionBridgeRun({
          connectionId: randomUUID(),
          mode: "shell",
          command: "true",
          prompt: "p",
          workspaceArchivePath: archive.archivePath,
          workspaceBytes: archive.bytes,
          workspaceSha256: archive.sha256,
          timeoutMs: 30_000,
        }),
      ).rejects.toMatchObject({ code: "execution_bridge_offline" });

      const { connectionId } = registerBridge({ execution: false });
      await expect(
        startExecutionBridgeRun({
          connectionId,
          mode: "shell",
          command: "true",
          prompt: "p",
          workspaceArchivePath: archive.archivePath,
          workspaceBytes: archive.bytes,
          workspaceSha256: archive.sha256,
          timeoutMs: 30_000,
        }),
      ).rejects.toBeInstanceOf(ExecutionBridgeError);
      await expect(
        startExecutionBridgeRun({
          connectionId,
          mode: "shell",
          command: "true",
          prompt: "p",
          workspaceArchivePath: archive.archivePath,
          workspaceBytes: archive.bytes,
          workspaceSha256: archive.sha256,
          timeoutMs: 30_000,
        }),
      ).rejects.toMatchObject({ code: "execution_bridge_not_enabled" });
    } finally {
      await archive.dispose();
    }
  });

  it("fails an active run when the gateway disconnects", async () => {
    const { socket, connectionId, session } = registerBridge();
    const source = await makeScratch("exec-bridge-drop-");
    await fsp.writeFile(path.join(source, "a.txt"), "a\n");
    const archive = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    try {
      const runPromise = startExecutionBridgeRun({
        connectionId,
        mode: "shell",
        command: "true",
        prompt: "p",
        workspaceArchivePath: archive.archivePath,
        workspaceBytes: archive.bytes,
        workspaceSha256: archive.sha256,
        timeoutMs: 30_000,
      });
      await waitFor(
        () => socket.frames.some((frame) => frame.type === "run-start"),
        "run-start",
      );
      unregisterAiGatewayBridgeSession(session.bridgeId, socket);
      await expect(runPromise).rejects.toMatchObject({
        code: "execution_bridge_offline",
      });
    } finally {
      await archive.dispose();
    }
  });
});
