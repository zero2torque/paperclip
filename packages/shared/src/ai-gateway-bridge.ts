import { z } from "zod";

/**
 * A local gateway bridge lets a command on a user's machine stay connected to
 * Paperclip over an outbound WebSocket. The server proxies model HTTP traffic
 * for a gateway connection to that command, so the harness only needs an HTTPS
 * base URL on the Paperclip origin.
 */
export const AI_GATEWAY_BRIDGE_PATH = "/api/ai-gateway-bridge";
export const AI_GATEWAY_BRIDGE_CONNECT_PATH = `${AI_GATEWAY_BRIDGE_PATH}/v1/connect`;
export const AI_GATEWAY_BRIDGE_PROTOCOL_VERSION = 1;
export const AI_GATEWAY_BRIDGE_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES = 1024 * 1024;
export const AI_GATEWAY_BRIDGE_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
export const AI_GATEWAY_BRIDGE_MAX_CONCURRENT_REQUESTS = 16;

/**
 * Optional bridge capability. A bridge that advertises `execution` accepts
 * workspace runs over the same outbound WebSocket the server uses for model
 * HTTP, so the server can schedule harness work on the bridge machine without
 * an inbound SSH listener.
 */
export const AI_GATEWAY_BRIDGE_EXECUTION_CAPABILITY = "execution";
export const aiGatewayBridgeCapabilitySchema = z.enum([
  AI_GATEWAY_BRIDGE_EXECUTION_CAPABILITY,
]);
export type AiGatewayBridgeCapability = z.infer<
  typeof aiGatewayBridgeCapabilitySchema
>;

export const AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES =
  512 * 1024 * 1024;
export const AI_GATEWAY_BRIDGE_MAX_EXECUTION_PROMPT_CHARS = 1_000_000;
export const AI_GATEWAY_BRIDGE_EXECUTION_LOG_CHUNK_BYTES = 96 * 1024;
export const AI_GATEWAY_BRIDGE_EXECUTION_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const BRIDGE_ID_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const BRIDGE_BASE_PATH = new RegExp(
  `^${AI_GATEWAY_BRIDGE_PATH}/(${BRIDGE_ID_PATTERN})/v1/?$`,
  "i",
);

export const aiGatewayBridgeMetadataSchema = z
  .object({
    id: z.string().uuid(),
    keyHash: z.string().regex(/^[a-f0-9]{64}$/),
    version: z.literal(AI_GATEWAY_BRIDGE_PROTOCOL_VERSION),
  })
  .strict();
export type AiGatewayBridgeMetadata = z.infer<
  typeof aiGatewayBridgeMetadataSchema
>;

export const aiGatewayBridgeProtocolSchema = z.enum([
  "messages",
  "responses",
  "chat",
]);
export type AiGatewayBridgeProtocol = z.infer<
  typeof aiGatewayBridgeProtocolSchema
>;

/** The URL a harness receives as its provider base URL. */
export function aiGatewayBridgeBaseUrl(
  apiBaseUrl: string,
  bridgeId: string,
): string {
  return `${apiBaseUrl.replace(/\/+$/, "")}${AI_GATEWAY_BRIDGE_PATH}/${bridgeId}/v1`;
}

export function parseAiGatewayBridgeBaseUrl(
  baseUrl: string | null | undefined,
): { bridgeId: string } | null {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    const match = url.pathname.match(BRIDGE_BASE_PATH);
    return match ? { bridgeId: match[1]! } : null;
  } catch {
    return null;
  }
}

export function isAiGatewayBridgeBaseUrl(
  baseUrl: string | null | undefined,
): boolean {
  return parseAiGatewayBridgeBaseUrl(baseUrl) !== null;
}

const headerRecordSchema = z
  .record(z.string().max(256), z.string().max(8192))
  .default({});

export const aiGatewayBridgeHelloFrameSchema = z
  .object({
    type: z.literal("hello"),
    protocolVersion: z.number().int().positive(),
    bridgeId: z.string().uuid(),
    connectionId: z.string().uuid(),
    protocol: aiGatewayBridgeProtocolSchema,
    agent: z.string().max(128).optional(),
    models: z.array(z.string().max(256)).max(200).optional(),
    capabilities: z.array(aiGatewayBridgeCapabilitySchema).max(8).optional(),
  })
  .strict();
export type AiGatewayBridgeHelloFrame = z.infer<
  typeof aiGatewayBridgeHelloFrameSchema
>;

export const aiGatewayBridgeResponseStartFrameSchema = z
  .object({
    type: z.literal("response-start"),
    requestId: z.string().min(1).max(128),
    status: z.number().int().min(100).max(599),
    headers: headerRecordSchema,
  })
  .strict();
export const aiGatewayBridgeResponseChunkFrameSchema = z
  .object({
    type: z.literal("response-chunk"),
    requestId: z.string().min(1).max(128),
    data: z.string().max(Math.ceil((AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES * 4) / 3) + 16),
  })
  .strict();
export const aiGatewayBridgeResponseEndFrameSchema = z
  .object({
    type: z.literal("response-end"),
    requestId: z.string().min(1).max(128),
  })
  .strict();
export const aiGatewayBridgeResponseErrorFrameSchema = z
  .object({
    type: z.literal("response-error"),
    requestId: z.string().min(1).max(128),
    message: z.string().max(4096),
  })
  .strict();
export const aiGatewayBridgePingFrameSchema = z
  .object({ type: z.literal("ping") })
  .strict();
export const aiGatewayBridgePongFrameSchema = z
  .object({ type: z.literal("pong") })
  .strict();

const executionChunkDataSchema = z
  .string()
  .max(Math.ceil((AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES * 4) / 3) + 16);
const executionLogDataSchema = z
  .string()
  .max(
    Math.ceil((AI_GATEWAY_BRIDGE_EXECUTION_LOG_CHUNK_BYTES * 4) / 3) + 16,
  );
const executionSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const executionEnvSchema = z
  .record(z.string().max(256), z.string().max(32768))
  .refine((value) => Object.keys(value).length <= 256, {
    message: "Too many environment entries.",
  });

export const aiGatewayBridgeRunStartFrameSchema = z
  .object({
    type: z.literal("run-start"),
    runId: z.string().uuid(),
    mode: z.enum(["acp", "shell"]),
    command: z.string().min(1).max(8192),
    args: z.array(z.string().max(8192)).max(64).default([]),
    prompt: z.string().max(AI_GATEWAY_BRIDGE_MAX_EXECUTION_PROMPT_CHARS),
    env: executionEnvSchema.default({}),
    workspaceBytes: z
      .number()
      .int()
      .min(0)
      .max(AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES),
    workspaceSha256: executionSha256Schema,
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(AI_GATEWAY_BRIDGE_EXECUTION_MAX_TIMEOUT_MS),
  })
  .strict();
export type AiGatewayBridgeRunStartFrame = z.infer<
  typeof aiGatewayBridgeRunStartFrameSchema
>;

export const aiGatewayBridgeRunInputChunkFrameSchema = z
  .object({
    type: z.literal("run-input-chunk"),
    runId: z.string().uuid(),
    seq: z.number().int().min(0).max(10_000_000),
    data: executionChunkDataSchema,
  })
  .strict();
export type AiGatewayBridgeRunInputChunkFrame = z.infer<
  typeof aiGatewayBridgeRunInputChunkFrameSchema
>;

export const aiGatewayBridgeRunCancelFrameSchema = z
  .object({
    type: z.literal("run-cancel"),
    runId: z.string().uuid(),
    reason: z.string().max(512).optional(),
  })
  .strict();
export type AiGatewayBridgeRunCancelFrame = z.infer<
  typeof aiGatewayBridgeRunCancelFrameSchema
>;

export const aiGatewayBridgeRunLogFrameSchema = z
  .object({
    type: z.literal("run-log"),
    runId: z.string().uuid(),
    seq: z.number().int().min(0).max(10_000_000),
    stream: z.enum(["stdout", "stderr"]),
    data: executionLogDataSchema,
  })
  .strict();
export type AiGatewayBridgeRunLogFrame = z.infer<
  typeof aiGatewayBridgeRunLogFrameSchema
>;

export const aiGatewayBridgeRunExitFrameSchema = z
  .object({
    type: z.literal("run-exit"),
    runId: z.string().uuid(),
    exitCode: z.number().int().nullable(),
    signal: z.string().max(64).nullable(),
    timedOut: z.boolean(),
    errorMessage: z.string().max(4096).optional(),
  })
  .strict();
export type AiGatewayBridgeRunExitFrame = z.infer<
  typeof aiGatewayBridgeRunExitFrameSchema
>;

export const aiGatewayBridgeRunOutputChunkFrameSchema = z
  .object({
    type: z.literal("run-output-chunk"),
    runId: z.string().uuid(),
    seq: z.number().int().min(0).max(10_000_000),
    data: executionChunkDataSchema,
  })
  .strict();
export type AiGatewayBridgeRunOutputChunkFrame = z.infer<
  typeof aiGatewayBridgeRunOutputChunkFrameSchema
>;

export const aiGatewayBridgeRunFinishedFrameSchema = z
  .object({
    type: z.literal("run-finished"),
    runId: z.string().uuid(),
    workspaceBytes: z
      .number()
      .int()
      .min(0)
      .max(AI_GATEWAY_BRIDGE_MAX_EXECUTION_WORKSPACE_BYTES),
    workspaceSha256: executionSha256Schema,
  })
  .strict();
export type AiGatewayBridgeRunFinishedFrame = z.infer<
  typeof aiGatewayBridgeRunFinishedFrameSchema
>;

export const aiGatewayBridgeRunErrorFrameSchema = z
  .object({
    type: z.literal("run-error"),
    runId: z.string().uuid(),
    message: z.string().max(4096),
  })
  .strict();
export type AiGatewayBridgeRunErrorFrame = z.infer<
  typeof aiGatewayBridgeRunErrorFrameSchema
>;

export const aiGatewayBridgeClientFrameSchema = z.discriminatedUnion("type", [
  aiGatewayBridgeHelloFrameSchema,
  aiGatewayBridgeResponseStartFrameSchema,
  aiGatewayBridgeResponseChunkFrameSchema,
  aiGatewayBridgeResponseEndFrameSchema,
  aiGatewayBridgeResponseErrorFrameSchema,
  aiGatewayBridgePongFrameSchema,
  aiGatewayBridgeRunLogFrameSchema,
  aiGatewayBridgeRunExitFrameSchema,
  aiGatewayBridgeRunOutputChunkFrameSchema,
  aiGatewayBridgeRunFinishedFrameSchema,
  aiGatewayBridgeRunErrorFrameSchema,
]);
export type AiGatewayBridgeClientFrame = z.infer<
  typeof aiGatewayBridgeClientFrameSchema
>;

export const aiGatewayBridgeRequestFrameSchema = z
  .object({
    type: z.literal("request"),
    requestId: z.string().min(1).max(128),
    method: z.enum(["GET", "POST", "DELETE"]),
    path: z.string().min(1).max(2048),
    headers: headerRecordSchema,
    body: z
      .string()
      .max(Math.ceil((AI_GATEWAY_BRIDGE_MAX_BODY_BYTES * 4) / 3) + 16)
      .optional(),
  })
  .strict();
export const aiGatewayBridgeCancelFrameSchema = z
  .object({
    type: z.literal("cancel"),
    requestId: z.string().min(1).max(128),
    reason: z.string().max(512).optional(),
  })
  .strict();
export const aiGatewayBridgeReadyFrameSchema = z
  .object({
    type: z.literal("ready"),
    protocolVersion: z.number().int().positive(),
    bridgeId: z.string().uuid(),
    connectionId: z.string().uuid(),
  })
  .strict();
export const aiGatewayBridgeServerPingFrameSchema = z
  .object({ type: z.literal("ping") })
  .strict();

export const aiGatewayBridgeServerFrameSchema = z.discriminatedUnion("type", [
  aiGatewayBridgeReadyFrameSchema,
  aiGatewayBridgeRequestFrameSchema,
  aiGatewayBridgeCancelFrameSchema,
  aiGatewayBridgeServerPingFrameSchema,
  aiGatewayBridgeRunStartFrameSchema,
  aiGatewayBridgeRunInputChunkFrameSchema,
  aiGatewayBridgeRunCancelFrameSchema,
]);
export type AiGatewayBridgeServerFrame = z.infer<
  typeof aiGatewayBridgeServerFrameSchema
>;
export type AiGatewayBridgeRequestFrame = z.infer<
  typeof aiGatewayBridgeRequestFrameSchema
>;
