// Step 18: the Worker's name in each environment, in one place. No imports
// here, so cloudflare.config.ts can load it. Every per-environment name
// (queues, Workflow) starts with one of these.
export const PRODUCTION_WORKER = "learn-mcp-step-19";
export const STAGING_WORKER = "learn-mcp-step-19-staging";
