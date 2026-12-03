import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Workspace archives travel between the Paperclip server and a local execution
 * bridge daemon as one gzipped tar stream. Both sides use the system `tar` so
 * git metadata, symlinks, and exec bits survive the round trip.
 */
export type WorkspaceArchiveErrorCode =
  | "workspace_archive_failed"
  | "workspace_archive_too_large"
  | "workspace_archive_corrupt";

export class WorkspaceArchiveError extends Error {
  constructor(
    message: string,
    readonly code: WorkspaceArchiveErrorCode,
  ) {
    super(message);
    this.name = "WorkspaceArchiveError";
  }
}

export interface WorkspaceArchiveHandle {
  readonly archivePath: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Removes the scratch directory that holds the archive. */
  dispose(): Promise<void>;
}

export interface CreateWorkspaceArchiveOptions {
  dir: string;
  maxBytes: number;
  exclude?: readonly string[];
  /** Parent directory for the scratch archive; defaults to the OS temp dir. */
  scratchDir?: string;
}

export interface ExtractWorkspaceArchiveOptions {
  archivePath: string;
  bytes: number;
  sha256: string;
  dir: string;
  exclude?: readonly string[];
}

/**
 * Ownership metadata for the server's paperclip-runtime directory. It is
 * generated per host, so it never travels with the workspace.
 */
export const WORKSPACE_ARCHIVE_PRESERVED_ENTRY = ".paperclip-runtime";
const DEFAULT_EXCLUDE = [".DS_Store", "._*", WORKSPACE_ARCHIVE_PRESERVED_ENTRY];

export async function createWorkspaceArchive(
  options: CreateWorkspaceArchiveOptions,
): Promise<WorkspaceArchiveHandle> {
  const dir = path.resolve(options.dir);
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new WorkspaceArchiveError(
      `Workspace directory does not exist: ${dir}`,
      "workspace_archive_failed",
    );
  }
  const scratch = await fs.mkdtemp(
    path.join(options.scratchDir ?? os.tmpdir(), "paperclip-workspace-archive-"),
  );
  const archivePath = path.join(scratch, "workspace.tar.gz");
  try {
    await writeTarArchive({
      dir,
      archivePath,
      exclude: mergeExclude(options.exclude),
      maxBytes: options.maxBytes,
    });
    const archiveStat = await fs.stat(archivePath);
    if (archiveStat.size > options.maxBytes) {
      throw new WorkspaceArchiveError(
        `Workspace archive is ${archiveStat.size} bytes, over the ${options.maxBytes} byte limit.`,
        "workspace_archive_too_large",
      );
    }
    const sha256 = await sha256File(archivePath);
    return {
      archivePath,
      bytes: archiveStat.size,
      sha256,
      dispose: async () => {
        await fs.rm(scratch, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await fs.rm(scratch, { recursive: true, force: true });
    throw err;
  }
}

export async function extractWorkspaceArchive(
  options: ExtractWorkspaceArchiveOptions,
): Promise<void> {
  const archiveStat = await fs.stat(options.archivePath).catch(() => null);
  if (!archiveStat) {
    throw new WorkspaceArchiveError(
      `Workspace archive is missing: ${options.archivePath}`,
      "workspace_archive_corrupt",
    );
  }
  if (archiveStat.size !== options.bytes) {
    throw new WorkspaceArchiveError(
      `Workspace archive size mismatch: expected ${options.bytes} bytes, received ${archiveStat.size}.`,
      "workspace_archive_corrupt",
    );
  }
  const sha256 = await sha256File(options.archivePath);
  if (sha256 !== options.sha256) {
    throw new WorkspaceArchiveError(
      "Workspace archive checksum mismatch.",
      "workspace_archive_corrupt",
    );
  }

  const dir = path.resolve(options.dir);
  await fs.mkdir(dir, { recursive: true });
  const scratch = await fs.mkdtemp(
    path.join(path.dirname(dir), ".paperclip-extract-"),
  );
  try {
    await extractTarArchive({
      archivePath: options.archivePath,
      dir: scratch,
      exclude: mergeExclude(options.exclude),
    });
    await replaceDirectoryContents(scratch, dir);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function mergeExclude(exclude: readonly string[] | undefined): string[] {
  return [...new Set([...DEFAULT_EXCLUDE, ...(exclude ?? [])])];
}

async function writeTarArchive(input: {
  dir: string;
  archivePath: string;
  exclude: readonly string[];
  maxBytes: number;
}): Promise<void> {
  const args = ["-czf", input.archivePath, "-C", input.dir];
  for (const pattern of input.exclude) args.push(`--exclude=${pattern}`);
  args.push(".");
  await runTar(args, input.archivePath, input.maxBytes);
}

async function extractTarArchive(input: {
  archivePath: string;
  dir: string;
  exclude: readonly string[];
}): Promise<void> {
  const args = ["-xzf", input.archivePath, "-C", input.dir];
  for (const pattern of input.exclude) args.push(`--exclude=${pattern}`);
  await runTar(args, null, null);
}

async function runTar(
  args: string[],
  watchPath: string | null,
  maxBytes: number | null,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", args, {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearInterval(watchdog);
      if (err) reject(err);
      else resolve();
    };
    const abort = (err: Error) => {
      if (settled) return;
      child.kill("SIGKILL");
      finish(err);
    };
    const watchdog =
      watchPath && maxBytes
        ? setInterval(() => {
            void fs
              .stat(watchPath)
              .then((stat) => {
                if (stat.size > maxBytes) {
                  abort(
                    new WorkspaceArchiveError(
                      `Workspace archive exceeded the ${maxBytes} byte limit.`,
                      "workspace_archive_too_large",
                    ),
                  );
                }
              })
              .catch(() => undefined);
          }, 250)
        : null;
    watchdog?.unref();

    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    child.on("error", (err) => {
      finish(
        new WorkspaceArchiveError(
          `Could not run tar: ${err.message}`,
          "workspace_archive_failed",
        ),
      );
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new WorkspaceArchiveError(
          `tar exited with ${code ?? signal ?? "an unknown status"}: ${stderr.trim().slice(-4000)}`,
          "workspace_archive_failed",
        ),
      );
    });
  });
}

async function replaceDirectoryContents(source: string, target: string) {
  for (const entry of await fs.readdir(target)) {
    if (entry === WORKSPACE_ARCHIVE_PRESERVED_ENTRY) continue;
    await fs.rm(path.join(target, entry), { recursive: true, force: true });
  }
  for (const entry of await fs.readdir(source)) {
    if (entry === WORKSPACE_ARCHIVE_PRESERVED_ENTRY) continue;
    await fs.rename(path.join(source, entry), path.join(target, entry));
  }
}
