import { describe, expect, it } from "vitest";
import {
  newStandardAgentDefaultGrantKeys,
  newStandardAgentDefaultGrants,
  readAgentDefaultGrantPolicy,
  rootAgentDefaultGrantKeys,
} from "./agent-default-grant-policy.js";
import { NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS, ROOT_AGENT_DEFAULT_CHANGE_GRANT_KEYS } from "./agent-permissions.js";

describe("agent default grant policy", () => {
  it("keeps Paperclip's sets while the variables are unset", () => {
    expect(newStandardAgentDefaultGrantKeys({})).toEqual(NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS);
    expect(rootAgentDefaultGrantKeys({})).toEqual(ROOT_AGENT_DEFAULT_CHANGE_GRANT_KEYS);
    expect(readAgentDefaultGrantPolicy({})).toEqual({ newAgent: null, rootAgent: null });
  });

  it("replaces each set with none or a list of permission keys", () => {
    const env = {
      PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS: " tasks:assign , inbox:manage,tasks:assign ",
      PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS: "none",
    };
    expect(newStandardAgentDefaultGrantKeys(env)).toEqual(["tasks:assign", "inbox:manage"]);
    expect(rootAgentDefaultGrantKeys(env)).toEqual([]);
    expect(readAgentDefaultGrantPolicy(env)).toEqual({ newAgent: ["tasks:assign", "inbox:manage"], rootAgent: [] });
    // The new-agent scopes still apply to whatever keys the operator keeps.
    expect(newStandardAgentDefaultGrants("agent-1", env)).toEqual([
      { permissionKey: "tasks:assign", scope: null },
      { permissionKey: "inbox:manage", scope: { responsibleUserOnly: true } },
    ]);
  });

  it.each([
    ["an empty value", "", /PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS must be "none".*it is empty/],
    ["an unknown key", "tasks:assign,agents:configur", /unknown permission keys: "agents:configur"/],
    ["an empty entry", "tasks:assign,", /unknown permission keys: ""/],
    ["none mixed with keys", "none,tasks:assign", /unknown permission keys: "none"/],
    ["a differently cased key", "Tasks:Assign", /unknown permission keys: "Tasks:Assign"/],
  ])("refuses %s instead of falling back to Paperclip's set", (_label, value, message) => {
    expect(() => readAgentDefaultGrantPolicy({ PAPERCLIP_NEW_AGENT_DEFAULT_GRANTS: value })).toThrow(message);
    expect(() => readAgentDefaultGrantPolicy({ PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS: value }))
      .toThrow(message.source.includes("must be") ? /PAPERCLIP_ROOT_AGENT_DEFAULT_GRANTS must be "none"/ : message);
  });
});
