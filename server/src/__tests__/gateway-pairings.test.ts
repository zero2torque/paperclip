import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  aiGatewayPairings,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import {
  hashAiGatewayBridgeKey,
  registerAiGatewayBridgeSession,
  unregisterAiGatewayBridgeSession,
} from "../services/ai-gateway-bridge.js";
import {
  aiGatewayPairingRoutes,
  gatewayPairingPublicRoutes,
} from "../routes/ai-gateway-pairings.js";
import { errorHandler } from "../middleware/index.js";

const PUBLIC_BASE_URL = "https://paperclip.example";
const pairingUrl = (companyId: string) =>
  `/api/companies/${companyId}/ai-connections/gateway-pairings`;

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let home = "";
const companyId = randomUUID();
const agentId = randomUUID();

function fakeSocket() {
  return { readyState: 1, send: vi.fn(), close: vi.fn() };
}

function boardApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      source: "local_implicit",
      userId: String(req.headers["x-test-user"] ?? "alice"),
      companyIds: [companyId],
      isInstanceAdmin: true,
    };
    next();
  });
  app.use(
    "/api",
    aiGatewayPairingRoutes(db, { authPublicBaseUrl: PUBLIC_BASE_URL }),
  );
  app.use(errorHandler);
  return app;
}

function anonymousApp() {
  const app = express();
  app.use(express.json());
  app.use(gatewayPairingPublicRoutes(db));
  app.use(errorHandler);
  return app;
}

function pairingInput() {
  return {
    name: "Local Claude gateway",
    protocol: "messages",
    agent: "claude",
    ownership: "personal",
    allAgents: false,
    agentIds: [agentId],
  };
}

async function generatePairing(userId = "alice") {
  const response = await request(boardApp())
    .post(pairingUrl(companyId))
    .set("x-test-user", userId)
    .send(pairingInput());
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body as { id: string; code: string; expiresAt: string };
}

beforeAll(async () => {
  home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "paperclip-gateway-pairing-tests-")),
  );
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "gateway-pairing-fixture");
  database = await startEmbeddedPostgresTestDatabase(
    "paperclip-gateway-pairing-db-",
  );
  db = createDb(database.connectionString);
  await db
    .insert(companies)
    .values({ id: companyId, name: "Gateway pairing tests", issuePrefix: "GWP" });
  await db
    .insert(agents)
    .values({ id: agentId, companyId, name: "Gateway", adapterType: "claude_local" });
  await db.insert(companyMemberships).values(
    ["alice", "bob"].map((principalId) => ({
      companyId,
      principalId,
      principalType: "user" as const,
      status: "active",
      membershipRole: "member",
    })),
  );
});

afterAll(async () => {
  await database?.cleanup();
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

describe("gateway pairing service and routes", () => {
  it("creates a one-time pairing and stores only the hashed code", async () => {
    const response = await request(boardApp())
      .post(pairingUrl(companyId))
      .send({ ...pairingInput(), model: "claude-sonnet-4-5" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { id, code, expiresAt } = response.body as {
      id: string;
      code: string;
      expiresAt: string;
    };
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(10 * 60_000);

    const [row] = await db
      .select()
      .from(aiGatewayPairings)
      .where(eq(aiGatewayPairings.id, id));
    expect(row).toMatchObject({
      companyId,
      operatorId: "alice",
      publicBaseUrl: PUBLIC_BASE_URL,
      consumedAt: null,
      connectionId: null,
    });
    expect(row.codeHash).toBe(createHash("sha256").update(code).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.config).toMatchObject({
      name: "Local Claude gateway",
      protocol: "messages",
      agent: "claude",
      model: "claude-sonnet-4-5",
      allAgents: false,
      agentIds: [agentId],
    });

    const [logged] = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, "ai_gateway_pairing"),
          eq(activityLog.entityId, id),
          eq(activityLog.action, "ai_gateway_pairing.created"),
        ),
      );
    expect(logged).toBeDefined();
  });

  it("requires an install target and rejects unknown fields", async () => {
    const app = boardApp();
    const missingTarget = await request(app)
      .post(pairingUrl(companyId))
      .send({ ...pairingInput(), allAgents: false, agentIds: [] });
    expect(missingTarget.status).toBe(400);

    const unknownField = await request(app)
      .post(pairingUrl(companyId))
      .send({ ...pairingInput(), apiKey: "leaked-key" });
    expect(unknownField.status).toBe(400);
  });

  it("reconnects a saved gateway on the same bridge and only rotates its key", async () => {
    const initial = await generatePairing();
    const initialRedeem = await request(anonymousApp()).post(
      `/api/gateway-pairings/${initial.code}/redeem`,
    );
    expect(initialRedeem.status, JSON.stringify(initialRedeem.body)).toBe(201);
    const original = initialRedeem.body as {
      connectionId: string;
      grantId: string;
      bridgeId: string;
      bridgeKey: string;
    };
    const [originalConnection] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, original.connectionId));

    const reconnect = await request(boardApp())
      .post(pairingUrl(companyId))
      .send({
        ...pairingInput(),
        agentIds: [],
        connectionId: original.connectionId,
      });
    expect(reconnect.status, JSON.stringify(reconnect.body)).toBe(201);

    const redeemed = await request(anonymousApp()).post(
      `/api/gateway-pairings/${reconnect.body.code}/redeem`,
    );
    expect(redeemed.status, JSON.stringify(redeemed.body)).toBe(201);
    const again = redeemed.body as {
      connectionId: string;
      grantId: string;
      bridgeId: string;
      bridgeKey: string;
      name: string;
      protocol: string;
      model: string | null;
    };
    expect(again.connectionId).toBe(original.connectionId);
    expect(again.grantId).toBe(original.grantId);
    expect(again.bridgeId).toBe(original.bridgeId);
    expect(again.bridgeKey).not.toBe(original.bridgeKey);
    expect(again).toMatchObject({
      name: "Local Claude gateway",
      protocol: "messages",
      model: null,
    });

    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, original.connectionId));
    const ai = connection.config.ai as unknown as {
      routing: unknown;
      gatewayBridge: { id: string; keyHash: string; version: number };
    };
    const originalAi = originalConnection!.config.ai as unknown as {
      routing: unknown;
    };
    expect(ai.routing).toEqual(originalAi.routing);
    expect(ai.gatewayBridge).toEqual({
      id: original.bridgeId,
      keyHash: hashAiGatewayBridgeKey(again.bridgeKey),
      version: 1,
    });
    expect(ai.gatewayBridge.keyHash).not.toBe(
      hashAiGatewayBridgeKey(original.bridgeKey),
    );

    const gatewayConnections = await db
      .select({ id: toolConnections.id })
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      );
    expect(
      gatewayConnections.filter(
        (row) => row.id === original.connectionId,
      ),
    ).toHaveLength(1);
  });

  it("only lets the gateway owner reconnect and only for local gateway connections", async () => {
    const pairing = await generatePairing();
    const redeem = await request(anonymousApp()).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    const { connectionId } = redeem.body as { connectionId: string };

    const foreign = await request(boardApp())
      .post(pairingUrl(companyId))
      .set("x-test-user", "bob")
      .send({ ...pairingInput(), agentIds: [], connectionId });
    expect(foreign.status, JSON.stringify(foreign.body)).toBe(403);

    const mismatch = await request(boardApp())
      .post(pairingUrl(companyId))
      .send({
        ...pairingInput(),
        agentIds: [],
        connectionId,
        protocol: "chat",
      });
    expect(mismatch.status, JSON.stringify(mismatch.body)).toBe(422);

    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    const ai = connection!.config.ai as Record<string, unknown>;
    await db
      .update(toolConnections)
      .set({
        config: {
          ...connection!.config,
          ai: { ...ai, gatewayBridge: undefined },
        },
      })
      .where(eq(toolConnections.id, connectionId));
    const notBridge = await request(boardApp())
      .post(pairingUrl(companyId))
      .send({ ...pairingInput(), agentIds: [], connectionId });
    expect(notBridge.status, JSON.stringify(notBridge.body)).toBe(422);
  });

  it("refuses company-wide installs without a connection manager", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        source: "session",
        userId: "bob",
        companyIds: [companyId],
        memberships: [
          { companyId, membershipRole: "member", status: "active" },
        ],
      };
      next();
    });
    app.use(
      "/api",
      aiGatewayPairingRoutes(db, { authPublicBaseUrl: PUBLIC_BASE_URL }),
    );
    app.use(errorHandler);
    const response = await request(app)
      .post(pairingUrl(companyId))
      .send({ ...pairingInput(), allAgents: true, agentIds: [] });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(await db.select().from(aiGatewayPairings).where(
      and(eq(aiGatewayPairings.companyId, companyId), eq(aiGatewayPairings.operatorId, "bob")),
    )).toHaveLength(0);
  });

  it("expires an earlier pending code when a new one is generated", async () => {
    const first = await generatePairing();
    const second = await generatePairing();
    const status = await request(boardApp()).get(
      `${pairingUrl(companyId)}/${first.id}`,
    );
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    expect(status.body.status).toBe("expired");
    const redeem = await request(anonymousApp()).post(
      `/api/gateway-pairings/${first.code}/redeem`,
    );
    expect(redeem.status).toBe(404);
    const stillPending = await request(boardApp()).get(
      `${pairingUrl(companyId)}/${second.id}`,
    );
    expect(stillPending.body.status).toBe("pending");
  });

  it("redeems anonymously into an installed gateway connection", async () => {
    const pairing = await generatePairing();
    const redeem = await request(anonymousApp()).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    expect(redeem.status, JSON.stringify(redeem.body)).toBe(201);
    expect(redeem.headers["cache-control"]).toBe("no-store");
    const redeemed = redeem.body as {
      pairingId: string;
      connectionId: string;
      grantId: string;
      bridgeId: string;
      bridgeKey: string;
      name: string;
      protocol: string;
      agent: string;
      model: string | null;
    };
    expect(redeemed.pairingId).toBe(pairing.id);
    expect(redeemed.bridgeKey).toMatch(/^pcb_[A-Za-z0-9_-]{43}$/);
    expect(redeemed).toMatchObject({
      name: "Local Claude gateway",
      protocol: "messages",
      agent: "claude",
      model: null,
    });

    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, redeemed.connectionId));
    expect(connection).toMatchObject({
      companyId,
      name: "Local Claude gateway",
      connectionPurpose: "ai",
      credentialPolicy: "per_user",
      createdByUserId: "alice",
    });
    const ai = connection.config.ai as Record<string, unknown>;
    expect(ai.provider).toBe("anthropic");
    expect(ai.routing).toEqual({
      kind: "gateway",
      protocol: "messages",
      baseUrl: `${PUBLIC_BASE_URL}/api/ai-gateway-bridge/${redeemed.bridgeId}/v1`,
      auth: "bearer",
      models: [],
    });
    expect(ai.gatewayBridge).toEqual({
      id: redeemed.bridgeId,
      keyHash: hashAiGatewayBridgeKey(redeemed.bridgeKey),
      version: 1,
    });
    expect(JSON.stringify(connection)).not.toContain(pairing.code);
    expect(JSON.stringify(connection)).not.toContain(redeemed.bridgeKey);

    const [grant] = await db
      .select()
      .from(connectionGrants)
      .where(eq(connectionGrants.id, redeemed.grantId));
    expect(grant).toMatchObject({
      companyId,
      connectionId: redeemed.connectionId,
      kind: "user",
      subjectUserId: "alice",
    });

    const installs = await db
      .select()
      .from(toolConnectionInstalls)
      .where(eq(toolConnectionInstalls.connectionId, redeemed.connectionId));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toMatchObject({ targetType: "agent", targetId: agentId });

    const [pairingRow] = await db
      .select()
      .from(aiGatewayPairings)
      .where(eq(aiGatewayPairings.id, pairing.id));
    expect(pairingRow.consumedAt).not.toBeNull();
    expect(pairingRow.connectionId).toBe(redeemed.connectionId);
    expect(pairingRow.grantId).toBe(redeemed.grantId);
  });

  it("refuses a code that is already redeemed", async () => {
    const pairing = await generatePairing();
    const app = anonymousApp();
    const first = await request(app).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    expect(first.status).toBe(201);
    const second = await request(app).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    expect(second.status).toBe(404);
    expect(second.body.error).toContain("expired, already used, or invalid");
  });

  it("refuses an expired code", async () => {
    const pairing = await generatePairing();
    await db
      .update(aiGatewayPairings)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(aiGatewayPairings.id, pairing.id));
    const response = await request(anonymousApp()).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    expect(response.status).toBe(404);
  });

  it("reports pairing status and live bridge presence to its operator only", async () => {
    const pairing = await generatePairing();
    const app = boardApp();
    const pending = await request(app).get(`${pairingUrl(companyId)}/${pairing.id}`);
    expect(pending.status).toBe(200);
    expect(pending.body).toMatchObject({
      status: "pending",
      connectionId: null,
      grantId: null,
      bridgeOnline: false,
    });

    const redeem = await request(anonymousApp()).post(
      `/api/gateway-pairings/${pairing.code}/redeem`,
    );
    expect(redeem.status).toBe(201);
    const { connectionId, grantId, bridgeId, bridgeKey } = redeem.body;

    const redeemed = await request(app).get(`${pairingUrl(companyId)}/${pairing.id}`);
    expect(redeemed.body).toEqual({
      status: "redeemed",
      connectionId,
      grantId,
      bridgeOnline: false,
      expiresAt: expect.any(String),
    });

    const socket = fakeSocket();
    registerAiGatewayBridgeSession({
      bridgeId,
      connectionId,
      companyId,
      keyHash: hashAiGatewayBridgeKey(bridgeKey),
      protocol: "messages",
      socket,
    });
    try {
      const online = await request(app).get(`${pairingUrl(companyId)}/${pairing.id}`);
      expect(online.body.bridgeOnline).toBe(true);
    } finally {
      unregisterAiGatewayBridgeSession(bridgeId, socket);
    }

    const foreign = await request(app)
      .get(`${pairingUrl(companyId)}/${pairing.id}`)
      .set("x-test-user", "bob");
    expect(foreign.status).toBe(404);
  });

  it("rate limits anonymous redemption attempts", async () => {
    const app = anonymousApp();
    const attempted: number[] = [];
    for (let attempt = 0; attempt < 21; attempt++) {
      const response = await request(app).post(
        `/api/gateway-pairings/${"x".repeat(32)}/redeem`,
      );
      attempted.push(response.status);
    }
    expect(attempted.slice(0, 20).every((status) => status === 404)).toBe(true);
    expect(attempted[20]).toBe(429);
  });
});
