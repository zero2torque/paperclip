import fsp from "node:fs/promises";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  asNumber,
  asString,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  joinPromptSections,
  parseObject,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import {
  AI_GATEWAY_BRIDGE_MAX_EXECUTION_PROMPT_CHARS,
  AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES,
  type AdapterEnvironmentCheck,
  type AdapterEnvironmentTestResult,
} from "@paperclipai/shared";
import {
  createWorkspaceArchive,
  extractWorkspaceArchive,
} from "@paperclipai/adapter-utils/workspace-archive";
import {
  ExecutionBridgeError,
  getExecutionBridgeStatus,
  startExecutionBridgeRun,
} from "../../services/execution-bridge.js";

const DEFAULT_COMMAND = "qoder --acp";
const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_TIMEOUT_SEC =
  (24 * 60 * 60 * 1000 - 60_000) / 1000;

function executionMode(config: Record<string, unknown>): "acp" | "shell" {
  return asString(config.executionMode, "acp").trim() === "shell"
    ? "shell"
    : "acp";
}

function failureResult(
  message: string,
  errorCode: string,
): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: message,
    errorCode,
    provider: "execution_bridge",
  };
}

function errorCodeFor(err: unknown): string {
  return err instanceof ExecutionBridgeError
    ? err.code
    : "execution_bridge_failed";
}

function buildPrompt(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
): string {
  const promptTemplate = asString(
    config.promptTemplate,
    DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const templateData = {
    agentId: ctx.agent.id,
    companyId: ctx.agent.companyId,
    runId: ctx.runId,
    company: { id: ctx.agent.companyId },
    agent: ctx.agent,
    run: { id: ctx.runId, source: "on_demand" },
    context: ctx.context,
  };
  const sections = selectPaperclipPromptSections(ctx.context, {
    resumedSession: false,
    includeCommunicationGuidance: false,
  });
  return joinPromptSections([
    selectInitialCommunicationGuidance(ctx.context, { resumedSession: false }),
    sections.wakePrompt,
    sections.taskContextNote,
    renderTemplate(promptTemplate, templateData),
  ]);
}

function buildExecutionEnv(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
  cwd: string,
): Record<string, string> {
  const workspaceContext = parseObject(ctx.context.paperclipWorkspace);
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(ctx.agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
    PAPERCLIP_RUN_ID: ctx.runId,
  };
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") env[key] = value;
  }
  const taskId =
    asString(ctx.context.taskId, "").trim() ||
    asString(ctx.context.issueId, "").trim();
  if (taskId) env.PAPERCLIP_TASK_ID = taskId;
  const wakeReason = asString(ctx.context.wakeReason, "").trim();
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: asString(workspaceContext.cwd, ""),
    workspaceSource: asString(workspaceContext.source, ""),
    workspaceId: asString(workspaceContext.workspaceId, ""),
    workspaceRepoUrl: asString(workspaceContext.repoUrl, ""),
    workspaceRepoRef: asString(workspaceContext.repoRef, ""),
    workspaceHints: Array.isArray(ctx.context.paperclipWorkspaces)
      ? ctx.context.paperclipWorkspaces.filter(
          (value): value is Record<string, unknown> =>
            typeof value === "object" && value !== null,
        )
      : [],
    agentHome: asString(workspaceContext.agentHome, ""),
    executionTargetIsRemote: false,
    executionCwd: cwd,
  });
  if (!env.PAPERCLIP_API_KEY?.trim() && ctx.authToken) {
    env.PAPERCLIP_API_KEY = ctx.authToken;
  }
  return env;
}

export async function execute(
  ctx: AdapterExecutionContext,
): Promise<AdapterExecutionResult> {
  const config = ctx.config;
  const connectionId = asString(config.connectionId, "").trim();
  if (!connectionId) {
    return failureResult(
      "Set the gateway connection ID. Run `paperclipai gateway serve` on the gateway machine and copy the connection ID it prints.",
      "execution_bridge_connection_missing",
    );
  }
  const status = getExecutionBridgeStatus(connectionId);
  if (!status.online) {
    return failureResult(
      "The local gateway is offline. Start `paperclipai gateway serve` on the gateway machine.",
      "execution_bridge_offline",
    );
  }
  if (!status.executionEnabled) {
    return failureResult(
      "The local gateway is connected without execution support. Restart it with `paperclipai gateway serve --enable-execution`.",
      "execution_bridge_not_enabled",
    );
  }

  const command = asString(config.agentCommand, DEFAULT_COMMAND).trim();
  if (!command) {
    return failureResult(
      "Set the agent command to run on the gateway machine.",
      "execution_bridge_command_missing",
    );
  }
  const mode = executionMode(config);
  const workspaceContext = parseObject(ctx.context.paperclipWorkspace);
  const cwd = asString(workspaceContext.cwd, "").trim()
    || asString(config.cwd, "").trim()
    || process.cwd();
  const cwdStat = await fsp.stat(cwd).catch(() => null);
  if (!cwdStat?.isDirectory()) {
    return failureResult(
      `The workspace directory does not exist: ${cwd}`,
      "execution_bridge_workspace_missing",
    );
  }

  const prompt = buildPrompt(ctx, config);
  if (!prompt.trim()) {
    return failureResult(
      "The run prompt is empty. Check the prompt template and the run context.",
      "execution_bridge_prompt_empty",
    );
  }
  if (prompt.length > AI_GATEWAY_BRIDGE_MAX_EXECUTION_PROMPT_CHARS) {
    return failureResult(
      `The run prompt is ${prompt.length} characters, over the ${AI_GATEWAY_BRIDGE_MAX_EXECUTION_PROMPT_CHARS} character bridge limit.`,
      "execution_bridge_prompt_too_large",
    );
  }
  const timeoutSec = Math.min(
    MAX_TIMEOUT_SEC,
    Math.max(30, asNumber(config.timeoutSec, DEFAULT_TIMEOUT_SEC)),
  );
  const env = buildExecutionEnv(ctx, config, cwd);

  await ctx.onMeta?.({
    adapterType: "execution_bridge",
    command,
    commandNotes: [
      `Workspace ${cwd} is archived, restored on the gateway machine, and synced back after the run.`,
      `Mode: ${mode}. Connection: ${connectionId}.`,
    ],
  });

  let archive: Awaited<ReturnType<typeof createWorkspaceArchive>>;
  try {
    archive = await createWorkspaceArchive({
      dir: cwd,
      maxBytes: AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES,
    });
  } catch (err) {
    return failureResult(
      err instanceof Error ? err.message : String(err),
      "execution_bridge_workspace_archive_failed",
    );
  }

  try {
    ctx.onDispatch?.();
    const run = await startExecutionBridgeRun({
      connectionId,
      mode,
      command,
      prompt,
      env,
      workspaceArchivePath: archive.archivePath,
      workspaceBytes: archive.bytes,
      workspaceSha256: archive.sha256,
      timeoutMs: timeoutSec * 1000,
      signal: ctx.signal,
      onLog: (stream, chunk) => {
        void ctx.onLog(stream, chunk).catch(() => undefined);
      },
    });
    try {
      await extractWorkspaceArchive({
        archivePath: run.outputArchive.path,
        bytes: run.outputArchive.bytes,
        sha256: run.outputArchive.sha256,
        dir: cwd,
      });
    } catch (err) {
      return failureResult(
        `The run finished but its workspace could not be restored: ${err instanceof Error ? err.message : String(err)}`,
        "execution_bridge_workspace_restore_failed",
      );
    } finally {
      await run.outputArchive.dispose();
    }
    return {
      exitCode: run.exitCode,
      signal: run.signal,
      timedOut: run.timedOut,
      errorMessage: run.errorMessage,
      provider: "execution_bridge",
    };
  } catch (err) {
    return failureResult(
      err instanceof Error ? err.message : String(err),
      errorCodeFor(err),
    );
  } finally {
    await archive.dispose();
  }
}

export async function testEnvironment(context: {
  config: Record<string, unknown>;
}): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const connectionId = asString(context.config.connectionId, "").trim();
  const command = asString(context.config.agentCommand, DEFAULT_COMMAND).trim();
  if (!connectionId) {
    checks.push({
      code: "execution_bridge_connection_missing",
      level: "error",
      message: "No gateway connection ID is configured.",
      hint: "Run `paperclipai gateway serve` on the gateway machine and paste the connection ID it prints.",
    });
  } else {
    const status = getExecutionBridgeStatus(connectionId);
    if (!status.online) {
      checks.push({
        code: "execution_bridge_offline",
        level: "error",
        message: `The gateway connection ${connectionId} is not connected.`,
        hint: "Keep `paperclipai gateway serve` running on the gateway machine.",
      });
    } else if (!status.executionEnabled) {
      checks.push({
        code: "execution_bridge_not_enabled",
        level: "error",
        message: "The gateway is connected but execution support is disabled.",
        hint: "Restart the gateway with `paperclipai gateway serve --enable-execution`.",
      });
    } else {
      checks.push({
        code: "execution_bridge_ready",
        level: "info",
        message: "The gateway is online and accepts workspace runs.",
      });
      if (status.activeRunId) {
        checks.push({
          code: "execution_bridge_busy",
          level: "warn",
          message: "A run is active on this gateway. New runs wait for it to finish.",
        });
      }
    }
  }
  if (!command) {
    checks.push({
      code: "execution_bridge_command_missing",
      level: "error",
      message: "No agent command is configured.",
      hint: "Set the command the gateway runs, for example `qoder --acp`.",
    });
  }
  const failed = checks.some((check) => check.level === "error");
  return {
    adapterType: "execution_bridge",
    status: failed ? "fail" : "pass",
    checks,
    testedAt: new Date().toISOString(),
  };
}

export function getConfigSchema() {
  return {
    fields: [
      {
        key: "connectionId",
        label: "Gateway connection ID",
        type: "text" as const,
        required: true,
        hint: "The connection ID printed by `paperclipai gateway serve`.",
      },
      {
        key: "executionMode",
        label: "Execution mode",
        type: "select" as const,
        default: "acp",
        options: [
          { value: "acp", label: "ACP session" },
          { value: "shell", label: "Shell command" },
        ],
        hint: "ACP runs the command as an Agent Client Protocol agent. Shell runs it with the prompt in PAPERCLIP_PROMPT and PAPERCLIP_PROMPT_FILE.",
      },
      {
        key: "agentCommand",
        label: "Agent command",
        type: "text" as const,
        default: DEFAULT_COMMAND,
        hint: "Command the gateway machine runs, for example `qoder --acp`.",
      },
      {
        key: "cwd",
        label: "Fallback working directory",
        type: "text" as const,
        default: "",
        hint: "Used when the agent has no workspace directory. Defaults to the server working directory.",
      },
      {
        key: "promptTemplate",
        label: "Prompt template",
        type: "textarea" as const,
        default: DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
      },
      {
        key: "timeoutSec",
        label: "Run timeout (seconds)",
        type: "number" as const,
        default: DEFAULT_TIMEOUT_SEC,
      },
    ],
  };
}

export const agentConfigurationDoc = `# Execution bridge

Adapter: execution_bridge

Sends the agent workspace to a machine running \`paperclipai gateway serve --enable-execution\`
over the gateway WebSocket bridge, runs the configured agent command there,
streams its output back, and restores the changed workspace into the Paperclip
workspace directory. No inbound SSH listener is required.

Fields:

- connectionId (string, required): gateway connection ID printed by the serve command.
- executionMode (\\"acp\\" | \\"shell\\", default \\"acp\\"): ACP agent session or shell command.
- agentCommand (string, default \\"qoder --acp\\"): command executed on the gateway machine.
- cwd (string, optional): fallback working directory when the agent has no workspace.
- promptTemplate (string, optional): prompt template rendered for each run.
- timeoutSec (number, default 1800): run timeout on both sides.

The workspace is capped at 512 MB per run. A run waits while another run uses the
same gateway connection.
`;
