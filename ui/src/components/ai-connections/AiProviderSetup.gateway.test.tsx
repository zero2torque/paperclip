// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { AiProviderSetup } from "./AiProviderSetup";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  createGatewayPairing: vi.fn(),
  gatewayPairingStatus: vi.fn(),
}));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: api }));
const agentsApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/api/agents", () => ({ agentsApi }));
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));
vi.mock("@/pages/apps/PluginMarketplace", () => ({ PluginTile: () => null }));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({
  ConnectionAccessDefaults: () => null,
  connectionDefaultSummarySentence: () => "",
}));

const PAIRING = {
  id: "pairing-1",
  code: "PAIRINGCODE1234567890abcdefghij",
  expiresAt: "2099-01-01T00:00:00.000Z",
};

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  api.list.mockResolvedValue({
    currentUserId: "user",
    canManageConnections: false,
    connections: [],
  });
  agentsApi.list.mockResolvedValue([]);
  api.createGatewayPairing.mockResolvedValue(PAIRING);
  api.gatewayPairingStatus.mockResolvedValue({
    status: "pending",
    connectionId: null,
    grantId: null,
    bridgeOnline: false,
    expiresAt: PAIRING.expiresAt,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  client.clear();
});

function button(label: string) {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === label,
  );
}

async function renderCommandMode(onComplete = vi.fn()) {
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company"
          agentId="agent"
          initialProvider="gateway"
          onCancel={vi.fn()}
          onComplete={onComplete}
        />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(button("Run a local command")).toBeDefined());
  flushSync(() => button("Run a local command")!.click());
  return onComplete;
}

async function generateCommand() {
  const submit = button("Generate command");
  expect(submit).toBeDefined();
  flushSync(() => submit!.closest("form")!.requestSubmit(submit!));
  await vi.waitFor(() =>
    expect(host.textContent).toContain(`paperclipai gateway connect ${PAIRING.code}`),
  );
}

it("generates a one-time command, polls its pairing, and completes when the gateway connects", async () => {
  const onComplete = await renderCommandMode();
  expect(api.createGatewayPairing).not.toHaveBeenCalled();
  expect(host.textContent).toContain("expires after 15 minutes");

  await generateCommand();
  expect(api.createGatewayPairing).toHaveBeenCalledExactlyOnceWith("company", {
    name: expect.stringMatching(/^Local gateway /),
    protocol: "responses",
    agent: "claude",
    ownership: "personal",
    allAgents: false,
    agentIds: ["agent"],
  });
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Waiting for the command to connect. Keep it running.",
    ),
  );
  expect(button("Copy command")).toBeDefined();
  expect(onComplete).not.toHaveBeenCalled();

  api.gatewayPairingStatus.mockResolvedValue({
    status: "redeemed",
    connectionId: "connection-1",
    grantId: "grant-1",
    bridgeOnline: true,
    expiresAt: PAIRING.expiresAt,
  });
  await client.refetchQueries({
    queryKey: ["ai-connections", "company", "gateway-pairing"],
  });
  await vi.waitFor(() =>
    expect(onComplete).toHaveBeenCalledWith({
      provider: "openai",
      method: "api_key",
      mode: "delegated",
      connectionId: "connection-1",
      grantId: "grant-1",
    }),
  );

  await client.refetchQueries({
    queryKey: ["ai-connections", "company", "gateway-pairing"],
  });
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it("offers a fresh code when the pairing expires", async () => {
  const onComplete = await renderCommandMode();
  api.gatewayPairingStatus.mockResolvedValue({
    status: "expired",
    connectionId: null,
    grantId: null,
    bridgeOnline: false,
    expiresAt: PAIRING.expiresAt,
  });
  await generateCommand();
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "This code expired. Generate a new command.",
    ),
  );
  expect(button("Generate command")).toBeDefined();

  const regenerated = { ...PAIRING, id: "pairing-2", code: "PAIRINGCODEZZZZ7890abcdefghij" };
  api.createGatewayPairing.mockResolvedValue(regenerated);
  flushSync(() => button("Generate command")!.closest("form")!.requestSubmit(button("Generate command")!));
  await vi.waitFor(() =>
    expect(host.textContent).toContain(`paperclipai gateway connect ${regenerated.code}`),
  );
  expect(api.createGatewayPairing).toHaveBeenCalledTimes(2);
  expect(onComplete).not.toHaveBeenCalled();
});

it("sends a custom ACP agent command with the generated command", async () => {
  await renderCommandMode();
  expect(host.querySelector('[aria-label="Agent command"]')).toBeNull();
  const trigger = host.querySelector<HTMLElement>(
    '[role="combobox"][aria-label="Local agent"]',
  )!;
  flushSync(() =>
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const custom = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent?.includes("Custom ACP agent"),
  );
  expect(custom).toBeDefined();
  flushSync(() => custom!.click());
  await new Promise((resolve) => setTimeout(resolve, 0));

  const commandInput = await vi.waitFor(() => {
    const input = host.querySelector<HTMLInputElement>('[aria-label="Agent command"]');
    expect(input).not.toBeNull();
    return input!;
  });
  const setValue = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  setValue.call(commandInput, "my-agent --acp");
  flushSync(() =>
    commandInput.dispatchEvent(new Event("input", { bubbles: true })),
  );

  await generateCommand();
  expect(api.createGatewayPairing).toHaveBeenCalledWith(
    "company",
    expect.objectContaining({ agent: "custom" }),
  );
  expect(host.textContent).toContain(
    "--agent-command 'my-agent --acp'",
  );
});

const RECONNECT_ACCOUNT: AiManagedConnectionSummary = {
  id: "connection-1",
  grantId: "grant-1",
  companyId: "company",
  provider: "openai",
  method: "api_key",
  name: "Local gateway abcd1234",
  routing: {
    kind: "gateway",
    protocol: "responses",
    auth: "bearer",
    baseUrl:
      "https://paperclip.example/api/ai-gateway-bridge/bridge-1/v1",
    models: [],
  },
  ownership: "personal",
  isDefault: false,
  status: "connected",
  gatewayBridge: { id: "bridge-1" },
};

it("reconnects a saved local gateway with a pairing command instead of a new connection", async () => {
  const onComplete = vi.fn();
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company"
          reconnect={RECONNECT_ACCOUNT}
          onCancel={vi.fn()}
          onComplete={onComplete}
        />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Generate command",
      ),
    ).toBe(true),
  );
  expect(host.textContent).toContain("rotates the saved key");
  expect(host.textContent).not.toContain("Run a local command");
  expect(host.querySelector('[aria-label="Model ID"]')).toBeNull();

  const submit = button("Generate command");
  flushSync(() => submit!.closest("form")!.requestSubmit(submit!));
  await vi.waitFor(() =>
    expect(api.createGatewayPairing).toHaveBeenCalledExactlyOnceWith(
      "company",
      {
        name: expect.stringMatching(/^Local gateway /),
        protocol: "responses",
        agent: "claude",
        ownership: "personal",
        allAgents: false,
        agentIds: [],
        connectionId: "connection-1",
      },
    ),
  );
  await vi.waitFor(() =>
    expect(host.textContent).toContain(`paperclipai gateway connect ${PAIRING.code}`),
  );
  expect(api.create).not.toHaveBeenCalled();

  api.gatewayPairingStatus.mockResolvedValue({
    status: "redeemed",
    connectionId: "connection-1",
    grantId: "grant-1",
    bridgeOnline: true,
    expiresAt: PAIRING.expiresAt,
  });
  await client.refetchQueries({
    queryKey: ["ai-connections", "company", "gateway-pairing"],
  });
  await vi.waitFor(() =>
    expect(onComplete).toHaveBeenCalledWith({
      provider: "openai",
      method: "api_key",
      mode: "delegated",
      connectionId: "connection-1",
      grantId: "grant-1",
    }),
  );
  expect(api.create).not.toHaveBeenCalled();
});
