import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { GatewayPairingConfig } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { toolConnections } from "./tool_access.js";

export const aiGatewayPairings = pgTable(
  "ai_gateway_pairings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    operatorId: text("operator_id").notNull(),
    codeHash: text("code_hash").notNull(),
    config: jsonb("config").$type<GatewayPairingConfig>().notNull(),
    publicBaseUrl: text("public_base_url").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    connectionId: uuid("connection_id").references(() => toolConnections.id, {
      onDelete: "set null",
    }),
    grantId: uuid("grant_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_gateway_pairings_code_uq").on(t.codeHash),
    index("ai_gateway_pairings_operator_idx").on(
      t.companyId,
      t.operatorId,
      t.consumedAt,
    ),
  ],
);
