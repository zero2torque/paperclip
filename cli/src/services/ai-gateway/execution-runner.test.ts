import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aiGatewayBridgeClientFrameSchema,
  aiGatewayBridgeRunStartFrameSchema,
  type AiGatewayBridgeClientFrame,
} from "@paperclipai/shared";
import {
  createWorkspaceArchive,
  extractWorkspaceArchive,
} from "@paperclipai/adapter-utils/workspace-archive";
import { ExecutionRunner } from "./execution-runner.js";

const scratchDirs: string[] = [];

async function makeScratch(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await Promise.all(
    scratchDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe.skipIf(process.platform === "win32")("execution runner (shell mode)", () => {
  it("runs the command in the synced workspace and returns the changed workspace", async () => {
    const stateDir = await makeScratch("exec-runner-state-");
    const source = await makeScratch("exec-runner-source-");
    await fsp.writeFile(path.join(source, "input.txt"), "before\n");
    const input = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    const runId = randomUUID();
    const frames: AiGatewayBridgeClientFrame[] = [];
    const notices: string[] = [];
    const runner = new ExecutionRunner({
      stateDir,
      keepWorkspaces: false,
      sendFrame: (frame) => {
        frames.push(aiGatewayBridgeClientFrameSchema.parse(frame));
        return true;
      },
      onNotice: (message) => notices.push(message),
    });
    try {
      runner.handleRunStart(
        aiGatewayBridgeRunStartFrameSchema.parse({
          type: "run-start",
          runId,
          mode: "shell",
          command: "printf 'agent output\\n'; printf 'after\\n' > input.txt",
          args: [],
          prompt: "change the file",
          env: { PAPERCLIP_TEST_MARKER: "runner" },
          workspaceBytes: input.bytes,
          workspaceSha256: input.sha256,
          timeoutMs: 30_000,
        }),
      );
      const archiveBuffer = await fsp.readFile(input.archivePath);
      runner.handleRunInputChunk({
        type: "run-input-chunk",
        runId,
        seq: 0,
        data: archiveBuffer.toString("base64"),
      });

      await waitFor(
        () =>
          frames.some(
            (frame) => frame.type === "run-finished" || frame.type === "run-error",
          ),
        "run completion",
      );
      const error = frames.find((frame) => frame.type === "run-error");
      expect(error).toBeUndefined();

      const exit = frames.find((frame) => frame.type === "run-exit");
      if (exit?.type !== "run-exit") throw new Error("missing run-exit");
      expect(exit.exitCode).toBe(0);
      expect(exit.timedOut).toBe(false);

      const logs = frames
        .filter((frame) => frame.type === "run-log" && frame.stream === "stdout")
        .map((frame) => Buffer.from((frame as { data: string }).data, "base64").toString("utf8"))
        .join("");
      expect(logs).toContain("agent output");

      const finished = frames.find((frame) => frame.type === "run-finished");
      if (finished?.type !== "run-finished") throw new Error("missing run-finished");
      const output = Buffer.concat(
        frames
          .filter((frame) => frame.type === "run-output-chunk")
          .sort((a, b) =>
            (a as { seq: number }).seq - (b as { seq: number }).seq,
          )
          .map((frame) => Buffer.from((frame as { data: string }).data, "base64")),
      );
      expect(output.length).toBe(finished.workspaceBytes);
      const outputPath = path.join(stateDir, "output.tar.gz");
      await fsp.writeFile(outputPath, output);
      const target = await makeScratch("exec-runner-target-");
      await extractWorkspaceArchive({
        archivePath: outputPath,
        bytes: finished.workspaceBytes,
        sha256: finished.workspaceSha256,
        dir: target,
      });
      expect(await fsp.readFile(path.join(target, "input.txt"), "utf8")).toBe("after\n");
      expect(notices.some((line) => line.includes(runId))).toBe(true);
    } finally {
      await runner.close();
      await input.dispose();
    }
  });
});
