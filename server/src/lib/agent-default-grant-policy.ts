import { PERMISSION_KEYS, type PermissionKey } from "@paperclipai/shared";
import {
  NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS,
  ROOT_AGENT_DEFAULT_CHANGE_GRANT_KEYS,
  newStandardAgentGrantScope,
} from "./agent-permissions.js";

/**
 * Operator policy for the direct grants Paperclip gives agents by default.
 * Each variable is unset (Paperclip's set), `none` (no grants), or a
 * comma-separated list of permission keys that replaces the set.
 */
export const NEW_AGENT_DEFAULT_GRANTS_ENV_KEY = "PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS";
export const ROOT_AGENT_DEFAULT_GRANTS_ENV_KEY = "PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS";

export type AgentDefaultGrantPolicyEnv = Record<string, string | undefined>;

const KNOWN_PERMISSION_KEYS = new Set<string>(PERMISSION_KEYS);

/**
 * Parses one policy variable. An empty value or an unknown key throws instead
 * of falling back to Paperclip's set: a typo must not hand out the broader
 * defaults the operator meant to replace.
 */
export function parseAgentDefaultGrantKeys(
  envKey: string,
  raw: string | undefined,
  fallback: readonly PermissionKey[],
): readonly PermissionKey[] {
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "none") return [];
  const entries = value.split(",").map((entry) => entry.trim());
  const unknown = entries.filter((entry) => !KNOWN_PERMISSION_KEYS.has(entry));
  if (value === "" || unknown.length > 0) {
    const problem = value === "" ? "it is empty" : `unknown permission keys: ${unknown.map((entry) => JSON.stringify(entry)).join(", ")}`;
    throw new Error(
      `${envKey} must be "none" or a comma-separated list of permission keys (${problem}). ` +
      `Known keys: ${PERMISSION_KEYS.join(", ")}. Unset it to keep Paperclip's default grants.`,
    );
  }
  return [...new Set(entries)] as PermissionKey[];
}

const cache = new Map<string, { raw: string | undefined; keys: readonly PermissionKey[] }>();

// Parse once per raw value, like the other operator policy variables: callers
// on process.env share one parse; tests passing their own env re-parse.
function resolveGrantKeys(envKey: string, fallback: readonly PermissionKey[], env: AgentDefaultGrantPolicyEnv) {
  const raw = env[envKey];
  const cached = cache.get(envKey);
  if (cached && cached.raw === raw) return cached.keys;
  const keys = parseAgentDefaultGrantKeys(envKey, raw, fallback);
  cache.set(envKey, { raw, keys });
  return keys;
}

/** The direct grants a new standard agent receives when it is activated. */
export function newStandardAgentDefaultGrantKeys(env: AgentDefaultGrantPolicyEnv = process.env): readonly PermissionKey[] {
  return resolveGrantKeys(NEW_AGENT_DEFAULT_GRANTS_ENV_KEY, NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS, env);
}

/** The new-agent default grants for one agent, with their scopes. */
export function newStandardAgentDefaultGrants(
  agentId: string,
  env: AgentDefaultGrantPolicyEnv = process.env,
): Array<{ permissionKey: PermissionKey; scope: Record<string, unknown> | null }> {
  return newStandardAgentDefaultGrantKeys(env).map((permissionKey) => ({
    permissionKey,
    scope: newStandardAgentGrantScope(permissionKey, agentId),
  }));
}

/** The grants startup and agent creation keep on a company's single root CEO agent. */
export function rootAgentDefaultGrantKeys(env: AgentDefaultGrantPolicyEnv = process.env): readonly PermissionKey[] {
  return resolveGrantKeys(ROOT_AGENT_DEFAULT_GRANTS_ENV_KEY, ROOT_AGENT_DEFAULT_CHANGE_GRANT_KEYS, env);
}

/**
 * Validates both variables. The server calls it at boot so an invalid policy
 * refuses startup; it returns the sets an operator replaced, for the log.
 */
export function readAgentDefaultGrantPolicy(env: AgentDefaultGrantPolicyEnv = process.env) {
  const newAgent = newStandardAgentDefaultGrantKeys(env);
  const rootAgent = rootAgentDefaultGrantKeys(env);
  return {
    newAgent: env[NEW_AGENT_DEFAULT_GRANTS_ENV_KEY] === undefined ? null : newAgent,
    rootAgent: env[ROOT_AGENT_DEFAULT_GRANTS_ENV_KEY] === undefined ? null : rootAgent,
  };
}
