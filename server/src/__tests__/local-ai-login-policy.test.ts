import { describe, expect, it } from "vitest";
import { supportsHostedGoogleAiLogin, supportsHostedOpenAiLogin, supportsLocalAiLogin } from "../services/local-ai-login-policy.js";
describe("server-host subscription login policy", () => {
  it("permits private self-hosted instances and explicit trusted hosts", () => {
    expect(supportsLocalAiLogin({ deploymentMode: "local_trusted", deploymentExposure: "private" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "private" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "trusted-host" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(false);
  });

  it("opts in to OpenAI device sign-in independently of local MCP trust", () => {
    expect(supportsHostedOpenAiLogin({})).toBe(false);
    expect(supportsHostedOpenAiLogin({ PAPERCLIP_HOSTED_OPENAI_LOGIN: "false" })).toBe(false);
    expect(supportsHostedOpenAiLogin({ PAPERCLIP_HOSTED_OPENAI_LOGIN: "true" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(false);
  });

  it("permits hosted Google Antigravity sign-in even on authenticated public deployments", () => {
    expect(supportsHostedGoogleAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(true);
    expect(supportsHostedGoogleAiLogin({ deploymentMode: "local_trusted", deploymentExposure: "private" })).toBe(true);
  });
});
