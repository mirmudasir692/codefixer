#!/usr/bin/env node
import { startRepl } from "./repl.js";
import { sessionStore } from "./core/sessionStore.js";
import type { PermissionMode } from "./types/index.js";

const args = process.argv.slice(2);
let resumeSessionId: string | undefined;
let permissionMode: PermissionMode = "default";

for (let i = 0; i < args.length; i++) {
  const arg = args[i];

  if ((arg === "--resume" || arg === "-r") && args[i + 1]) {
    resumeSessionId = args[i + 1];
    i++;
    continue;
  }

  if (arg === "--continue" || arg === "-c") {
    resumeSessionId = sessionStore.listSessions(1)[0]?.id;
    continue;
  }

  if (arg === "--yes" || arg === "-y") {
    permissionMode = "yes";
    continue;
  }

  if (arg === "--yolo") {
    permissionMode = "yolo";
    continue;
  }

  if (arg === "--read-only" || arg === "--ask") {
    permissionMode = "read-only";
    continue;
  }
}

await startRepl({ resumeSessionId, permissionMode });
