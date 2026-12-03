import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkspaceArchiveError,
  createWorkspaceArchive,
  extractWorkspaceArchive,
} from "./workspace-archive.js";

const scratchDirs: string[] = [];

async function makeScratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("workspace archive", () => {
  it("round-trips a workspace and preserves paperclip-runtime on the target", async () => {
    const source = await makeScratch("archive-source-");
    await writeFile(path.join(source, "README.md"), "hello workspace\n");
    await mkdir(path.join(source, "src"));
    await writeFile(path.join(source, "src", "index.ts"), "export const x = 1;\n");
    await chmod(path.join(source, "src", "index.ts"), 0o755);
    await mkdir(path.join(source, ".paperclip-runtime"));
    await writeFile(
      path.join(source, ".paperclip-runtime", "host.json"),
      '{"generated":"on daemon"}\n',
    );

    const archive = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    try {
      const target = await makeScratch("archive-target-");
      await mkdir(path.join(target, ".paperclip-runtime"));
      await writeFile(path.join(target, ".paperclip-runtime", "host.json"), "server-owned\n");
      await writeFile(path.join(target, "stale.txt"), "remove me\n");

      await extractWorkspaceArchive({
        archivePath: archive.archivePath,
        bytes: archive.bytes,
        sha256: archive.sha256,
        dir: target,
      });

      expect(await readFile(path.join(target, "README.md"), "utf8")).toBe("hello workspace\n");
      expect(await readFile(path.join(target, "src", "index.ts"), "utf8")).toBe(
        "export const x = 1;\n",
      );
      expect((await stat(path.join(target, "src", "index.ts"))).mode & 0o111).not.toBe(0);
      expect(await readFile(path.join(target, ".paperclip-runtime", "host.json"), "utf8")).toBe(
        "server-owned\n",
      );
      await expect(stat(path.join(target, "stale.txt"))).rejects.toThrow();
      await expect(stat(path.join(target, ".paperclip-runtime", "host.json"))).resolves.toBeTruthy();
    } finally {
      await archive.dispose();
    }
  });

  it("rejects archives over the byte limit", async () => {
    const source = await makeScratch("archive-large-");
    await writeFile(path.join(source, "big.txt"), "x".repeat(4096));
    await expect(
      createWorkspaceArchive({ dir: source, maxBytes: 64 }),
    ).rejects.toMatchObject({
      code: "workspace_archive_too_large",
    });
  });

  it("rejects archives that fail checksum verification and leaves the target untouched", async () => {
    const source = await makeScratch("archive-corrupt-");
    await writeFile(path.join(source, "file.txt"), "content\n");
    const archive = await createWorkspaceArchive({ dir: source, maxBytes: 10_000_000 });
    try {
      const target = await makeScratch("archive-corrupt-target-");
      await writeFile(path.join(target, "keep.txt"), "keep\n");
      const failed = extractWorkspaceArchive({
        archivePath: archive.archivePath,
        bytes: archive.bytes,
        sha256: "0".repeat(64),
        dir: target,
      });
      await expect(failed).rejects.toBeInstanceOf(WorkspaceArchiveError);
      await expect(failed).rejects.toMatchObject({ code: "workspace_archive_corrupt" });
      expect(await readFile(path.join(target, "keep.txt"), "utf8")).toBe("keep\n");
    } finally {
      await archive.dispose();
    }
  });
});
