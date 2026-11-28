export const LSP_REQUEST_TIMEOUT_MS = 15_000;
export const LSP_INITIALIZE_TIMEOUT_MS = 20_000;
export const LSP_SHUTDOWN_TIMEOUT_MS = 3_000;
export const LSP_LANGUAGE_IDS = {
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".jsx": "javascriptreact",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
};
export const LSP_SERVER_CONFIGS = [
    {
        id: "typescript",
        command: "typescript-language-server",
        args: ["--stdio"],
        extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
        installHint: "npm install -g typescript-language-server typescript",
    },
    {
        id: "python",
        command: "pyright-langserver",
        args: ["--stdio"],
        extensions: [".py"],
        installHint: "npm install -g pyright",
    },
    {
        id: "go",
        command: "gopls",
        args: ["serve"],
        extensions: [".go"],
        installHint: "go install golang.org/x/tools/gopls@latest",
    },
    {
        id: "rust",
        command: "rust-analyzer",
        args: [],
        extensions: [".rs"],
        installHint: "rustup component add rust-analyzer",
    },
];
export const PRETTIER_EXTENSIONS = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
    ".md",
    ".css",
    ".scss",
    ".html",
    ".yaml",
    ".yml",
]);
