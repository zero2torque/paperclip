CREATE TABLE "ai_gateway_pairings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"operator_id" text NOT NULL,
	"code_hash" text NOT NULL,
	"config" jsonb NOT NULL,
	"public_base_url" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"connection_id" uuid,
	"grant_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_gateway_pairings" ADD CONSTRAINT "ai_gateway_pairings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_gateway_pairings" ADD CONSTRAINT "ai_gateway_pairings_connection_id_tool_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."tool_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_gateway_pairings_code_uq" ON "ai_gateway_pairings" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "ai_gateway_pairings_operator_idx" ON "ai_gateway_pairings" USING btree ("company_id","operator_id","consumed_at");