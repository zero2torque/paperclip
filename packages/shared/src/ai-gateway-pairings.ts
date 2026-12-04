import { z } from "zod";
import { aiGatewayBridgeProtocolSchema } from "./ai-gateway-bridge.js";

/**
 * A gateway pairing lets the board UI hand a local machine one short-lived,
 * single-use code instead of a long command with connection parameters. The
 * code is redeemed anonymously by `paperclipai gateway connect <code>`.
 */
export const GATEWAY_PAIRING_AGENTS = [
  "claude",
  "codex",
  "gemini",
  "kimi",
  "custom",
] as const;
export const gatewayPairingAgentSchema = z.enum(GATEWAY_PAIRING_AGENTS);
export type GatewayPairingAgent = z.infer<typeof gatewayPairingAgentSchema>;

export const gatewayPairingConfigSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    protocol: aiGatewayBridgeProtocolSchema,
    agent: gatewayPairingAgentSchema,
    model: z.string().trim().min(1).max(256).optional(),
    ownership: z.literal("personal").default("personal"),
    allAgents: z.boolean().default(false),
    agentIds: z.array(z.string().uuid()).max(1000).default([]),
    /** Saved local gateway connection to reconnect; rotates its bridge key. */
    connectionId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (
      !config.connectionId &&
      !config.allAgents &&
      config.agentIds.length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Choose at least one agent, or install the gateway on every agent.",
        path: ["agentIds"],
      });
    }
  });
export type GatewayPairingConfig = z.infer<typeof gatewayPairingConfigSchema>;

/** Request body for creating a pairing; it mirrors an AI connection intent. */
export const createGatewayPairingSchema = gatewayPairingConfigSchema;
export type CreateGatewayPairing = z.infer<typeof createGatewayPairingSchema>;

export interface CreateGatewayPairingResponse {
  id: string;
  code: string;
  expiresAt: string;
}

export type GatewayPairingState = "pending" | "redeemed" | "expired";

export interface GatewayPairingStatus {
  status: GatewayPairingState;
  connectionId: string | null;
  grantId: string | null;
  bridgeOnline: boolean;
  expiresAt: string;
}

export interface RedeemGatewayPairingResponse {
  pairingId: string;
  connectionId: string;
  grantId: string;
  bridgeId: string;
  bridgeKey: string;
  name: string;
  protocol: "messages" | "responses" | "chat";
  agent: GatewayPairingAgent;
  model: string | null;
}
