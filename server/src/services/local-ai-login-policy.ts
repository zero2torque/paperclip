import type { DeploymentMode, DeploymentExposure } from "@paperclipai/shared";

export type LocalAiLoginPolicyOptions = {
  deploymentMode?: DeploymentMode;
  deploymentExposure?: DeploymentExposure;
  trustedLocalStdioRuntimeHost?: string | null;
};

/** Same server-host boundary as local stdio runtimes. */
export function supportsLocalAiLogin(options: LocalAiLoginPolicyOptions) {
  return options.deploymentMode !== "authenticated" || options.deploymentExposure !== "public" || Boolean(
    options.trustedLocalStdioRuntimeHost ?? process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST ?? process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST,
  );
}

/**
 * Codex device authorization uses Paperclip's per-attempt CODEX_HOME. A
 * self-hosted operator can opt in without trusting arbitrary local MCP stdio.
 */
export function supportsHostedOpenAiLogin(env: NodeJS.ProcessEnv = process.env) {
  return env.PAPERCLIP_HOSTED_OPENAI_LOGIN === "true";
}

/**
 * Antigravity Google sign-in launches Paperclip's pinned, isolated
 * `agy_acp_server.par` closure with a private per-attempt home rather than
 * touching an ambient host CLI, so authenticated public deployments can safely
 * relay the user's pasted loopback redirect.
 */
export function supportsHostedGoogleAiLogin(_options: LocalAiLoginPolicyOptions = {}) {
  return true;
}
