import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { createGatewayPairingSchema } from "@paperclipai/shared";
import { notFound, tooManyRequests } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { createInviteRateLimiter } from "../services/invite-rate-limit.js";
import { gatewayPairingService } from "../services/gateway-pairings.js";
import {
  assertAiConnectionCreateAccess,
  responsibleUserForAiRequest,
} from "./ai-connections.js";
import { connectionManagementGuard } from "./connection-management-authz.js";
import { resolveBaseUrl } from "./access.js";

const companyPairingPath = "/companies/:companyId/ai-connections/gateway-pairings";

/** Board-authenticated pairing routes; mounted with the AI connection routes. */
export function aiGatewayPairingRoutes(
  db: Db,
  options: { authPublicBaseUrl?: string } = {},
) {
  const router = Router();
  const managementGuard = connectionManagementGuard(db, "ai");
  const service = gatewayPairingService(db);

  router.post(
    companyPairingPath,
    managementGuard(
      "connections:configure",
      "POST /companies/:companyId/ai-connections/gateway-pairings",
      { personal: true },
    ),
    validate(createGatewayPairingSchema),
    async (req, res) => {
      const companyId = z.uuid().parse(req.params.companyId);
      const config = createGatewayPairingSchema.parse(req.body);
      const userId = await assertAiConnectionCreateAccess(
        db,
        req,
        companyId,
        config,
      );
      const pairing = await service.create({
        companyId,
        operatorId: userId,
        config,
        publicBaseUrl: resolveBaseUrl(req, options.authPublicBaseUrl),
      });
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json(pairing);
    },
  );

  router.get(
    `${companyPairingPath}/:pairingId`,
    managementGuard(
      "connections:read",
      "GET /companies/:companyId/ai-connections/gateway-pairings/:pairingId",
      { personal: true },
    ),
    async (req, res) => {
      const companyId = z.uuid().parse(req.params.companyId);
      const pairingId = z.uuid().parse(req.params.pairingId);
      const userId = responsibleUserForAiRequest(req);
      if (!userId) throw notFound("Gateway pairing not found");
      res.setHeader("Cache-Control", "no-store");
      res.json(await service.status(companyId, pairingId, userId));
    },
  );

  return router;
}

/** Public pair-code redemption; mounted before actor middleware. */
export function gatewayPairingPublicRoutes(db: Db) {
  const router = Router();
  const service = gatewayPairingService(db);
  const limiter = createInviteRateLimiter({ windowMs: 60_000, maxRequests: 20 });

  router.post("/api/gateway-pairings/:code/redeem", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const limit = limiter.consume(req.ip || req.socket.remoteAddress || "unknown");
    res.setHeader("X-RateLimit-Limit", String(limit.limit));
    res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSeconds));
      throw tooManyRequests("Too many pairing attempts", {
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }
    const result = await service.redeem((req.params.code as string).trim());
    res.status(201).json(result);
  });

  return router;
}
