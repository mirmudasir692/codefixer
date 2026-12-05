import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  configurePermissions,
  requestApproval,
  resetPermissions,
  setPermissionMode,
} from "../src/utils/permissions/index.js";
import { evaluatePermission, globToRegExp } from "../src/utils/permissions/policy.js";
import { extractToolError, isToolDenied } from "../src/utils/codemode.js";
import type { ApprovalRequest, PermissionConfig } from "../src/types/permissions.js";

function request(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    tool: "edit_file",
    risk: "write",
    title: "Edit a.txt",
    target: "a.txt",
    ...overrides,
  };
}

function config(overrides: Partial<PermissionConfig> = {}): PermissionConfig {
  return { default: "ask", tools: {}, paths: [], ...overrides };
}

beforeEach(() => {
  resetPermissions();
});

describe("evaluatePermission", () => {
  test("always allows read risk", () => {
    assert.equal(
      evaluatePermission(request({ risk: "read" }), config({ default: "deny" }), "read-only"),
      "allow",
    );
  });

  test("denies writes in read-only mode", () => {
    assert.equal(evaluatePermission(request(), config(), "read-only"), "deny");
  });

  test("yes mode allows writes and asks for destructive tools", () => {
    assert.equal(evaluatePermission(request(), config(), "yes"), "allow");
    assert.equal(evaluatePermission(request({ risk: "destructive" }), config(), "yes"), "ask");
  });

  test("yolo mode allows destructive tools", () => {
    assert.equal(evaluatePermission(request({ risk: "destructive" }), config(), "yolo"), "allow");
  });

  test("tool deny wins over a matching path allow", () => {
    const result = evaluatePermission(
      request(),
      config({
        tools: { edit_file: "deny" },
        paths: [{ glob: "src/**", tools: ["edit_file"], decision: "allow" }],
      }),
      "default",
    );
    assert.equal(result, "deny");
  });

  test("a matching path allow permits a tool that defaults to ask", () => {
    const result = evaluatePermission(
      request({ target: "src/a.ts" }),
      config({
        paths: [{ glob: "src/**", tools: ["edit_file"], decision: "allow" }],
      }),
      "default",
    );
    assert.equal(result, "allow");
  });

  test("a matching path deny wins over a tool allow", () => {
    const result = evaluatePermission(
      request({ target: "secrets/a.env" }),
      config({
        tools: { edit_file: "allow" },
        paths: [{ glob: "**/*.env", decision: "deny" }],
      }),
      "default",
    );
    assert.equal(result, "deny");
  });

  test("glob matching supports recursive and single-segment patterns", () => {
    assert.equal(globToRegExp("src/**").test("src/a/b.ts"), true);
    assert.equal(globToRegExp("src/**").test("lib/a.ts"), false);
    assert.equal(globToRegExp("*.ts").test("a.ts"), true);
    assert.equal(globToRegExp("*.ts").test("src/a.ts"), false);
    assert.equal(globToRegExp("src/**/*.ts").test("src/a/b.ts"), true);
  });
});

describe("requestApproval", () => {
  test("policy allow skips the prompt", async () => {
    let prompted = false;
    const result = await requestApproval(request(), {
      config: config({ tools: { edit_file: "allow" } }),
      isInteractive: true,
      confirm: async () => {
        prompted = true;
        return true;
      },
      confirmDestructive: async () => true,
      render: () => {},
    });
    assert.equal(result.allowed, true);
    assert.equal(result.source, "policy");
    assert.equal(prompted, false);
  });

  test("policy deny does not prompt", async () => {
    let prompted = false;
    const result = await requestApproval(request(), {
      config: config({ tools: { edit_file: "deny" } }),
      isInteractive: true,
      confirm: async () => {
        prompted = true;
        return true;
      },
      confirmDestructive: async () => true,
      render: () => {},
    });
    assert.equal(result.allowed, false);
    assert.equal(result.source, "policy");
    assert.equal(prompted, false);
  });

  test("ask without an interactive terminal denies", async () => {
    const result = await requestApproval(request(), {
      config: config(),
      isInteractive: false,
      confirm: async () => true,
      confirmDestructive: async () => true,
      render: () => {},
    });
    assert.equal(result.allowed, false);
    assert.equal(result.source, "non-interactive");
  });

  test("accepts an interactive approval and renders the request", async () => {
    let rendered = false;
    const result = await requestApproval(request({ preview: undefined }), {
      config: config(),
      isInteractive: true,
      confirm: async () => true,
      confirmDestructive: async () => false,
      render: () => {
        rendered = true;
      },
    });
    assert.equal(result.allowed, true);
    assert.equal(result.source, "user");
    assert.equal(rendered, true);
  });

  test("uses the supplied denial message", async () => {
    const result = await requestApproval(
      request({ deniedMessage: "User denied edit permission." }),
      {
        config: config(),
        isInteractive: true,
        confirm: async () => false,
        confirmDestructive: async () => false,
        render: () => {},
      },
    );
    assert.equal(result.allowed, false);
    assert.equal(result.source, "user");
    assert.equal(result.reason, "User denied edit permission.");
  });

  test("destructive requests use the destructive confirmation", async () => {
    let normalPrompted = false;
    let destructivePrompted = false;
    const result = await requestApproval(request({ risk: "destructive" }), {
      config: config(),
      isInteractive: true,
      confirm: async () => {
        normalPrompted = true;
        return true;
      },
      confirmDestructive: async () => {
        destructivePrompted = true;
        return true;
      },
      render: () => {},
    });
    assert.equal(result.allowed, true);
    assert.equal(normalPrompted, false);
    assert.equal(destructivePrompted, true);
  });

  test("configurePermissions applies the mode", async () => {
    configurePermissions({ mode: "read-only" });
    const result = await requestApproval(request(), {
      config: config({ tools: { edit_file: "allow" } }),
      isInteractive: true,
      confirm: async () => true,
      confirmDestructive: async () => true,
      render: () => {},
    });
    assert.equal(result.allowed, false);
    assert.equal(result.source, "mode");
  });

  test("setPermissionMode switches to turbo (yolo) at runtime", async () => {
    setPermissionMode("yolo");
    const result = await requestApproval(request({ risk: "destructive" }), {
      config: config(),
      isInteractive: true,
      confirmChoice: async () => "no",
      render: () => {},
    });
    assert.equal(result.allowed, true);
    assert.equal(result.source, "mode");
  });

  test("approval choice yes allows the call and plays a sound", async () => {
    let sounds = 0;
    const result = await requestApproval(request(), {
      config: config(),
      isInteractive: true,
      confirmChoice: async () => "yes",
      playSound: () => {
        sounds++;
      },
      render: () => {},
    });
    assert.equal(result.allowed, true);
    assert.equal(result.source, "user");
    assert.equal(sounds, 1);
  });

  test("approval choice no uses the supplied denial message", async () => {
    const result = await requestApproval(
      request({ deniedMessage: "User denied edit permission." }),
      {
        config: config(),
        isInteractive: true,
        confirmChoice: async () => "no",
        render: () => {},
      },
    );
    assert.equal(result.allowed, false);
    if (!result.allowed) {
      assert.equal(result.reason, "User denied edit permission.");
      assert.equal(result.skipped, undefined);
    }
  });

  test("approval choice skip denies but marks the action as skipped", async () => {
    const result = await requestApproval(request(), {
      config: config(),
      isInteractive: true,
      confirmChoice: async () => "skip",
      render: () => {},
    });
    assert.equal(result.allowed, false);
    if (!result.allowed) {
      assert.equal(result.skipped, true);
      assert.match(result.reason, /skipped/i);
    }
  });
});

describe("tool denials", () => {
  test("isToolDenied recognizes denial results", () => {
    assert.equal(isToolDenied({ ok: false, denied: true, error: "no" }), true);
    assert.equal(isToolDenied({ ok: false, error: "boom" }), false);
  });

  test("extractToolError ignores denials", () => {
    assert.equal(extractToolError({ ok: false, denied: true, error: "User denied" }), null);
    assert.equal(extractToolError({ ok: false, error: "boom" }), "boom");
  });
});
