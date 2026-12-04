import { Command } from "commander";
import {
  addCommonClientOptions,
  handleCommandError,
  type BaseClientOptions,
} from "./client/common.js";
import { runGatewayConnect, runGatewayServe } from "../services/ai-gateway/run.js";

interface GatewayServeCommandOptions extends BaseClientOptions {
  name?: string;
  agent?: string;
  agentCommand?: string;
  protocol?: string;
  model?: string;
  agentId?: string | string[];
  allAgents?: boolean;
  cwd?: string;
  stateDir?: string;
  port?: string;
}

interface GatewayConnectCommandOptions extends BaseClientOptions {
  agent?: string;
  agentCommand?: string;
  cwd?: string;
  stateDir?: string;
  port?: string;
}

export function registerGatewayCommands(program: Command): void {
  const gateway = program
    .command("gateway")
    .description("Run a local agent gateway that Paperclip can reach over HTTPS");

  addCommonClientOptions(
    gateway
      .command("connect")
      .description(
        "Connect this machine's agent with a one-time code from Paperclip (no login required)",
      )
      .argument("<code>", "One-time pairing code shown in Paperclip")
      .option(
        "--agent <agent>",
        "Override the paired ACP agent: claude, codex, gemini, kimi, or custom",
      )
      .option(
        "--agent-command <command>",
        "ACP agent command to spawn (required when the agent is custom)",
      )
      .option("--cwd <dir>", "Working directory for the local agent")
      .option("--state-dir <dir>", "Directory for local ACP session state")
      .option(
        "--port <port>",
        "Local debug HTTP port (0 picks a free port)",
        "0",
      )
      .action(async (code: string, options: GatewayConnectCommandOptions) => {
        try {
          await runGatewayConnect({ ...options, code });
        } catch (err) {
          handleCommandError(err);
        }
      }),
  );

  addCommonClientOptions(
    gateway
      .command("serve")
      .description(
        "Register this machine's agent as a Paperclip gateway and keep its outbound bridge online",
      )
      .option("--name <name>", "Connection name shown in the AI connections list")
      .option(
        "--agent <agent>",
        "ACP agent to run: claude, codex, gemini, kimi, or custom",
        "claude",
      )
      .option(
        "--agent-command <command>",
        "ACP agent command to spawn (required for --agent custom)",
      )
      .option(
        "--protocol <protocol>",
        "Model API protocol: messages, responses, or chat",
        "messages",
      )
      .option("--model <model>", "Model id to expose for this connection")
      .option(
        "--agent-id <ids...>",
        "Install the gateway connection on one or more agent IDs",
      )
      .option(
        "--all-agents",
        "Install the gateway connection on every agent in the company",
      )
      .option("--cwd <dir>", "Working directory for the local agent")
      .option("--state-dir <dir>", "Directory for local ACP session state")
      .option(
        "--port <port>",
        "Local debug HTTP port (0 picks a free port)",
        "0",
      )
      .action(async (options: GatewayServeCommandOptions) => {
        try {
          await runGatewayServe(options);
        } catch (err) {
          handleCommandError(err);
        }
      }),
    { includeCompany: true },
  );
}
