import { execFileSync } from "node:child_process";
function runGit(args, cwd) {
    try {
        const out = execFileSync("git", args, {
            cwd,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 2000,
        }).trim();
        return out.length > 0 ? out : null;
    }
    catch {
        return null;
    }
}
export function detectGitBranches(cwd = process.cwd()) {
    const current = runGit(["branch", "--show-current"], cwd);
    const remoteHead = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
    const defaultBranch = remoteHead ? remoteHead.replace(/^origin\//, "") : current;
    return { current, defaultBranch };
}
