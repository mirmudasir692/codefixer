#!/usr/bin/env node
import { startRepl } from "./repl.js";
import { sessionStore } from "./core/sessionStore.js";
const args = process.argv.slice(2);
let resumeSessionId;
for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--resume" || args[i] === "-r") && args[i + 1]) {
        resumeSessionId = args[i + 1];
        break;
    }
    if (args[i] === "--continue" || args[i] === "-c") {
        resumeSessionId = sessionStore.listSessions(1)[0]?.id;
        break;
    }
}
await startRepl({ resumeSessionId });
