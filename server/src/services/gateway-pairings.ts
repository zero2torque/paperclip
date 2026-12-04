import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import {
  type Db,
  aiGatewayPairings,
  toolConnections,
} from "@paperclipai/db";
import {
  AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
  aiConnectionMetadataSchema,
  aiGatewayBridgeBaseUrl,
  createAiConnectionSchema,
  type CreateGatewayPairingResponse,
  type GatewayPairingConfig,
  type GatewayPairingStatus,
  type RedeemGatewayPairingResponse,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { aiConnectionService } from "./ai-connections.js";
import {
  hashAiGatewayBridgeKey,
  isAiGatewayBridgeOnline,
} from "./ai-gateway-bridge.js";

export const GATEWAY_PAIRING_TTL_MS = 15 * 60_000;
const GATEWAY_PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export function gatewayPairingService(db: Db) {
  const connections = aiConnectionService(db);

  /**
   * A reconnect pairing reuses the saved connection's bridge id and routing so
   * `save()` accepts it as the same connection; only the bridge key rotates.
   */
  async function reconnectTarget(companyId: string, connectionId: string) {
    const [row] = await db
      .select({ name: toolConnections.name, config: toolConnections.config })
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, connectionId),
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      )
      .limit(1);
    const parsed = row
      ? aiConnectionMetadataSchema.safeParse(row.config?.ai)
      : undefined;
    const routing = parsed?.success ? parsed.data.routing : undefined;
    if (
      !row ||
      !parsed?.success ||
      routing?.kind !== "gateway" ||
      !parsed.data.gatewayBridge
    )
      throw unprocessable(
        "Choose a saved local gateway connection to reconnect.",
      );
    return {
      name: row.name,
      provider: parsed.data.provider,
      routing,
      bridgeId: parsed.data.gatewayBridge.id,
    };
  }

  async function create(input: {
    companyId: string;
    operatorId: string;
    config: GatewayPairingConfig;
    publicBaseUrl: string;
  }): Promise<CreateGatewayPairingResponse> {
    const target = input.config.connectionId
      ? await reconnectTarget(input.companyId, input.config.connectionId)
      : undefined;
    if (target && target.routing.protocol !== input.config.protocol)
      throw unprocessable(
        "The saved local gateway uses a different API format.",
      );
    const code = randomBytes(24).toString("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + GATEWAY_PAIRING_TTL_MS);
    const created = await db.transaction(async (tx) => {
      await tx
        .update(aiGatewayPairings)
        .set({ expiresAt: now, updatedAt: now })
        .where(
          and(
            eq(aiGatewayPairings.companyId, input.companyId),
            eq(aiGatewayPairings.operatorId, input.operatorId),
            isNull(aiGatewayPairings.consumedAt),
            gt(aiGatewayPairings.expiresAt, now),
          ),
        );
      const [row] = await tx
        .insert(aiGatewayPairings)
        .values({
          companyId: input.companyId,
          operatorId: input.operatorId,
          codeHash: hashCode(code),
          config: input.config,
          publicBaseUrl: input.publicBaseUrl,
          expiresAt,
        })
        .returning();
      return row!;
    });
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "user",
      actorId: input.operatorId,
      action: "ai_gateway_pairing.created",
      entityType: "ai_gateway_pairing",
      entityId: created.id,
      details: {
        agent: input.config.agent,
        protocol: input.config.protocol,
        allAgents: input.config.allAgents,
        agentIdCount: input.config.agentIds.length,
        ...(target ? { reconnectConnectionId: input.config.connectionId } : {}),
      },
    });
    return {
      id: created.id,
      code,
      expiresAt: created.expiresAt.toISOString(),
    };
  }

  async function redeem(code: string): Promise<RedeemGatewayPairingResponse> {
    const invalid = () =>
      notFound("Pairing code expired, already used, or invalid.");
    if (!GATEWAY_PAIRING_CODE_PATTERN.test(code)) throw invalid();
    const now = new Date();
    const [pairing] = await db
      .update(aiGatewayPairings)
      .set({ consumedAt: now, updatedAt: now })
      .where(
        and(
          eq(aiGatewayPairings.codeHash, hashCode(code)),
          isNull(aiGatewayPairings.consumedAt),
          gt(aiGatewayPairings.expiresAt, now),
        ),
      )
      .returning();
    if (!pairing) throw invalid();

    const config = pairing.config;
    const target = config.connectionId
      ? await reconnectTarget(pairing.companyId, config.connectionId)
      : undefined;
    if (target && target.routing.protocol !== config.protocol)
      throw unprocessable(
        "The saved local gateway uses a different API format.",
      );
    const bridgeId = target?.bridgeId ?? randomUUID();
    const bridgeKey = `pcb_${randomBytes(32).toString("base64url")}`;
    const routing = target?.routing ?? {
      kind: "gateway" as const,
      protocol: config.protocol,
      baseUrl: aiGatewayBridgeBaseUrl(pairing.publicBaseUrl, bridgeId),
      auth: "bearer" as const,
      models: config.model ? [{ id: config.model }] : [],
    };
    const input = createAiConnectionSchema.parse({
      provider: target
        ? target.provider
        : config.protocol === "messages"
          ? "anthropic"
          : "openai",
      method: "api_key",
      name: target?.name ?? config.name,
      ownership: "personal",
      allAgents: target ? false : config.allAgents,
      agentIds: target ? [] : config.agentIds,
      ...(config.connectionId ? { connectionId: config.connectionId } : {}),
      routing,
      apiKey: bridgeKey,
    });
    const saved = await connections.save(
      pairing.companyId,
      pairing.operatorId,
      input,
      bridgeKey,
      undefined,
      now,
      undefined,
      undefined,
      {
        id: bridgeId,
        keyHash: hashAiGatewayBridgeKey(bridgeKey),
        version: AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
      },
    );
    await db
      .update(aiGatewayPairings)
      .set({
        connectionId: saved.connectionId,
        grantId: saved.grantId,
        updatedAt: new Date(),
      })
      .where(eq(aiGatewayPairings.id, pairing.id));
    await logActivity(db, {
      companyId: pairing.companyId,
      actorType: "user",
      actorId: pairing.operatorId,
      action: "ai_gateway_pairing.redeemed",
      entityType: "ai_gateway_pairing",
      entityId: pairing.id,
      details: { connectionId: saved.connectionId, grantId: saved.grantId },
    });
    return {
      pairingId: pairing.id,
      connectionId: saved.connectionId,
      grantId: saved.grantId,
      bridgeId,
      bridgeKey,
      name: target?.name ?? config.name,
      protocol: config.protocol,
      agent: config.agent,
      model: target ? (routing.models[0]?.id ?? null) : (config.model ?? null),
    };
  }

  async function status(
    companyId: string,
    pairingId: string,
    operatorId: string,
  ): Promise<GatewayPairingStatus> {
    const [pairing] = await db
      .select()
      .from(aiGatewayPairings)
      .where(
        and(
          eq(aiGatewayPairings.id, pairingId),
          eq(aiGatewayPairings.companyId, companyId),
          eq(aiGatewayPairings.operatorId, operatorId),
        ),
      )
      .limit(1);
    if (!pairing) throw notFound("Gateway pairing not found");
    let bridgeOnline = false;
    if (pairing.connectionId) {
      const [connection] = await db
        .select({ config: toolConnections.config })
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.id, pairing.connectionId),
            eq(toolConnections.companyId, companyId),
          ),
        )
        .limit(1);
      const metadata = aiConnectionMetadataSchema.safeParse(
        connection?.config?.ai,
      );
      if (metadata.success && metadata.data.gatewayBridge) {
        bridgeOnline = isAiGatewayBridgeOnline(
          metadata.data.gatewayBridge.id,
        );
      }
    }
    return {
      status: pairing.consumedAt
        ? "redeemed"
        : pairing.expiresAt.getTime() <= Date.now()
          ? "expired"
          : "pending",
      connectionId: pairing.connectionId,
      grantId: pairing.grantId,
      bridgeOnline,
      expiresAt: pairing.expiresAt.toISOString(),
    };
  }

  return { create, redeem, status };
}
