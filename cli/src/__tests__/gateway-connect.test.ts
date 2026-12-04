import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerGatewayCommands } from "../commands/gateway.js";
import { runGatewayConnect } from "../services/ai-gateway/run.js";

vi.mock("../services/ai-gateway/acp-session.js", () => ({
  GatewayAcpSession: class {},
  defaultAgentCommand: () => "claude",
}));

describe("gateway command registration", () => {
  it("registers connect with a single pairing-code argument and no team context", () => {
    const program = new Command();
    registerGatewayCommands(program);
    const gateway = program.commands.find((command) => command.name() === "gateway");
    expect(gateway).toBeDefined();
    const connect = gateway!.commands.find((command) => command.name() === "connect");
    expect(connect).toBeDefined();
    expect(connect!.registeredArguments.map((argument) => argument.name())).toEqual(["code"]);
    const flags = connect!.options.map((option) => option.long);
    for (const flag of [
      "--api-base",
      "--json",
      "--agent",
      "--agent-command",
      "--cwd",
      "--state-dir",
      "--port",
    ]) {
      expect(flags).toContain(flag);
    }
    expect(flags).not.toContain("--company-id");
  });

  it("keeps gateway serve for scripted registration", () => {
    const program = new Command();
    registerGatewayCommands(program);
    const gateway = program.commands.find((command) => command.name() === "gateway");
    const serve = gateway!.commands.find((command) => command.name() === "serve");
    const flags = serve!.options.map((option) => option.long);
    for (const flag of [
      "--company-id",
      "--name",
      "--agent",
      "--agent-id",
      "--all-agents",
      "--protocol",
      "--model",
    ]) {
      expect(flags).toContain(flag);
    }
  });
});

describe("gateway connect redemption", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("redeems the pairing code anonymously and reports unusable codes", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({ error: "Pairing code expired, already used, or invalid." }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      runGatewayConnect({ code: "pair-code-1234567890", apiBase: "http://127.0.0.1:9" }),
    ).rejects.toThrow(/expired, already used, or invalid/);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "http://127.0.0.1:9/api/gateway-pairings/pair-code-1234567890/redeem",
    );
    expect(String(calls[0]!.init.method).toUpperCase()).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBeUndefined();
  });
});
