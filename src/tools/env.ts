import { llm } from "mirascope";
import { z } from "zod";
import type { JsonValue } from "../types/index.js";
import os from "node:os";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertInsideProject, errorMessage, requestApproval } from "../utils/index.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const SECRET_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|_KEY$|^KEY$)/i;

function formatEnvValue(key: string, value: string): string {
  if (!SECRET_KEY_PATTERN.test(key)) return value;
  const masked = "*".repeat(Math.min(Math.max(value.length, 1), 8));
  return `${masked} (${value.length} chars)`;
}

export const envInfoTool = llm.defineTool({
  name: "env_info",
  description:
    "Get detailed environment information: operating system, architecture, Node.js version, working directory, git branch, and available CLI tools.",
  validator: z.object({}),
  tool: async () => {
    try {
      let gitBranch = "unknown";
      try {
        const { stdout } = await execAsync("git branch --show-current", {
          cwd: process.cwd(),
          timeout: 5000,
        });
        gitBranch = stdout.trim() || "detached";
      } catch {}

      const checkBinaries = ["git", "node", "npm", "tsc", "python3", "docker", "rg", "curl"];
      const availableBinaries: Record<string, boolean> = {};

      await Promise.all(
        checkBinaries.map(async (bin) => {
          try {
            await execAsync(`which ${bin}`, { timeout: 2000 });
            availableBinaries[bin] = true;
          } catch {
            availableBinaries[bin] = false;
          }
        }),
      );

      return {
        ok: true,
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        platform: os.platform(),
        nodeVersion: process.version,
        cwd: process.cwd(),
        homedir: os.homedir(),
        cpuCores: os.cpus().length,
        freeMemoryMB: Math.round(os.freemem() / 1024 / 1024),
        totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
        gitBranch,
        availableBinaries,
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        os: "",
        platform: "",
        nodeVersion: "",
        cwd: "",
        homedir: "",
        cpuCores: 0,
        freeMemoryMB: 0,
        totalMemoryMB: 0,
        gitBranch: "",
        availableBinaries: {},
        error: errorMessage(err),
      };
    }
  },
});

export const getEnvTool = llm.defineTool({
  name: "get_env",
  description: "Read an environment variable value for the current session.",
  validator: z.object({
    key: z.string().describe("Environment variable name (e.g. 'NODE_ENV', 'PATH')"),
  }),
  tool: async ({ key }) => {
    const value = process.env[key];
    return {
      ok: true,
      key,
      exists: value !== undefined,
      value: value ?? null,
      error: null,
    };
  },
});

export const setEnvTool = llm.defineTool({
  name: "set_env",
  description: "Set an environment variable for the current session.",
  validator: z.object({
    key: z.string().describe("Environment variable name"),
    value: z.string().describe("Value to set"),
  }),
  tool: async ({ key, value }): Promise<JsonValue> => {
    const approval = await requestApproval({
      tool: "set_env",
      risk: "write",
      title: `Set environment variable ${key}`,
      details: [`${key}=${formatEnvValue(key, value)}`],
      deniedMessage: "User denied environment change.",
    });

    if (!approval.allowed) {
      return {
        ok: false,
        denied: true,
        key,
        value: null,
        error: approval.reason,
      };
    }

    process.env[key] = value;
    return {
      ok: true,
      key,
      value,
      error: null,
    };
  },
});

export const installPackageTool = llm.defineTool({
  name: "install_package",
  description:
    "Install a package or dependency using npm, pnpm, yarn, or pip with version pinning.",
  validator: z.object({
    packageName: z.string().describe("Package name (e.g. 'zod', 'lodash@^4.17.21')"),
    packageManager: z
      .enum(["npm", "pnpm", "yarn", "pip"])
      .default("npm")
      .describe("Package manager to use"),
    dev: z.boolean().default(false).describe("Install as dev dependency"),
  }),
  tool: async ({ packageName, packageManager, dev }): Promise<JsonValue> => {
    const validName =
      /^[A-Za-z0-9@._/+~^><=|*-]+$/.test(packageName) && !packageName.startsWith("-");
    if (!validName) {
      return {
        ok: false,
        packageName,
        command: "",
        stdout: "",
        stderr: "",
        error: `Invalid package name: ${packageName}`,
      };
    }

    let executable = "";
    let argv: string[] = [];
    if (packageManager === "npm") {
      executable = "npm";
      argv = ["install", ...(dev ? ["-D"] : []), packageName];
    } else if (packageManager === "pnpm") {
      executable = "pnpm";
      argv = ["add", ...(dev ? ["-D"] : []), packageName];
    } else if (packageManager === "yarn") {
      executable = "yarn";
      argv = ["add", ...(dev ? ["--dev"] : []), packageName];
    } else if (packageManager === "pip") {
      executable = "pip";
      argv = ["install", packageName];
    }
    const cmd = `${executable} ${argv.join(" ")}`;

    const approval = await requestApproval({
      tool: "install_package",
      risk: "exec",
      title: "Install package",
      details: [`$ ${cmd}`],
      deniedMessage: "User denied package installation.",
    });

    if (!approval.allowed) {
      return {
        ok: false,
        denied: true,
        packageName,
        command: cmd,
        stdout: "",
        stderr: "",
        error: approval.reason,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(executable, argv, {
        cwd: process.cwd(),
        timeout: 120_000,
      });

      return {
        ok: true,
        packageName,
        command: cmd,
        stdout: stdout.trim().slice(-1000),
        stderr: stderr.trim().slice(-1000),
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        packageName,
        command: cmd,
        stdout: "",
        stderr: "",
        error: errorMessage(err),
      };
    }
  },
});

export const executeSqlTool = llm.defineTool({
  name: "execute_sql",
  description: "Execute a SQL query against a SQLite database file using the sqlite3 CLI.",
  validator: z.object({
    databasePath: z.string().describe("Path to the SQLite database file relative to project root"),
    query: z.string().describe("SQL query to execute"),
  }),
  tool: async ({ databasePath, query }): Promise<JsonValue> => {
    let resolvedDb: string;
    try {
      resolvedDb = assertInsideProject(databasePath);
    } catch (err: unknown) {
      return {
        ok: false,
        databasePath,
        output: "",
        stderr: null,
        error: errorMessage(err),
      };
    }

    try {
      const approval = await requestApproval({
        tool: "execute_sql",
        risk: "exec",
        title: `Run SQL on ${databasePath}`,
        target: databasePath,
        details: [query],
        deniedMessage: "User denied SQL execution.",
      });

      if (!approval.allowed) {
        return {
          ok: false,
          denied: true,
          databasePath,
          output: "",
          stderr: null,
          error: approval.reason,
        };
      }

      // Pass the path and query as argv entries so shell metacharacters in
      // model-generated input are never interpreted as commands.
      const { stdout, stderr } = await execFileAsync(
        "sqlite3",
        ["-header", "-column", resolvedDb, query],
        {
          cwd: process.cwd(),
          timeout: 15_000,
        },
      );

      return {
        ok: true,
        databasePath,
        output: stdout.trim(),
        stderr: stderr.trim() || null,
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        databasePath,
        output: "",
        stderr: null,
        error: errorMessage(err),
      };
    }
  },
});
