import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ConfiguredModel } from "../types/agent.js";
import type { ModelsConfigFile } from "../types/models.js";
import { parseJsonWithSchema } from "../utils/index.js";
import { isSmallModel } from "./projectContext.js";

const DEFAULT_SMALL_MODEL_NUM_CTX = 8192;
const DEFAULT_CLOUD_MODEL_NUM_CTX = 32768;

const ConfiguredModelSchema = z.object({
  name: z.string(),
  url: z.string(),
  apiKey: z.string().optional(),
  numCtx: z.number().int().positive().optional(),
});

const ModelsConfigArraySchema = z.array(ConfiguredModelSchema);

const ModelsConfigFileSchema = z.object({
  activeModel: z.string().optional(),
  models: ModelsConfigArraySchema,
});

export function getModelsFilePath(): string {
  if (process.env.CODEFIXER_MODELS_PATH) {
    return process.env.CODEFIXER_MODELS_PATH;
  }
  return path.join(homedir(), ".codefixer", "models.json");
}

export async function readConfigFile(): Promise<ModelsConfigFile> {
  const filePath = getModelsFilePath();
  try {
    const raw = await readFile(filePath, "utf-8");
    const arrayResult = parseJsonWithSchema(raw, ModelsConfigArraySchema);
    if (arrayResult) {
      return { models: arrayResult };
    }
    return parseJsonWithSchema(raw, ModelsConfigFileSchema) ?? { models: [] };
  } catch {
    return { models: [] };
  }
}

export async function writeConfigFile(config: ModelsConfigFile): Promise<void> {
  const filePath = getModelsFilePath();
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(config, null, 2), "utf-8");
}

export async function loadConfiguredModels(): Promise<ConfiguredModel[]> {
  const config = await readConfigFile();
  return config.models;
}

export async function getConfiguredModel(name: string): Promise<ConfiguredModel | undefined> {
  const models = await loadConfiguredModels();
  return models.find((m) => m.name.toLowerCase() === name.toLowerCase());
}

export async function saveConfiguredModel(model: ConfiguredModel): Promise<ConfiguredModel> {
  const config = await readConfigFile();
  const idx = config.models.findIndex((m) => m.name.toLowerCase() === model.name.toLowerCase());
  if (idx !== -1) {
    config.models[idx] = { ...config.models[idx], ...model };
  } else {
    config.models.push(model);
  }
  await writeConfigFile(config);
  return model;
}

export async function deleteConfiguredModel(name: string): Promise<boolean> {
  const config = await readConfigFile();
  const initialLen = config.models.length;
  config.models = config.models.filter((m) => m.name.toLowerCase() !== name.toLowerCase());
  if (config.models.length !== initialLen) {
    if (config.activeModel?.toLowerCase() === name.toLowerCase()) {
      delete config.activeModel;
    }
    await writeConfigFile(config);
    return true;
  }
  return false;
}

export async function getActiveModelName(): Promise<string | undefined> {
  const config = await readConfigFile();
  return config.activeModel;
}

export async function setActiveModelName(name: string): Promise<void> {
  const config = await readConfigFile();
  config.activeModel = name;
  await writeConfigFile(config);
}

export function normalizeModelUrl(rawUrl: string): string {
  let url = rawUrl.trim();
  if (!url) return url;
  url = url.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url)) {
    url = `http://${url}`;
  }
  try {
    const parsed = new URL(url);
    if (!parsed.pathname || parsed.pathname === "/" || parsed.pathname === "") {
      parsed.pathname = "/v1";
      url = parsed.toString().replace(/\/+$/, "");
    }
  } catch {}
  return url;
}

export function getProviderLabel(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes("ollama") || lower.includes(":11434")) return "Ollama";
  if (lower.includes("groq")) return "Groq";
  if (lower.includes("openrouter")) return "OpenRouter";
  if (lower.includes("together")) return "Together";
  if (lower.includes("deepseek")) return "DeepSeek";
  if (lower.includes("anthropic")) return "Anthropic";
  if (lower.includes("google")) return "Google";
  if (lower.includes("openai")) return "OpenAI";
  try {
    const parsed = new URL(url);
    return parsed.hostname;
  } catch {
    return "Custom";
  }
}

export function resolveModelNumCtx(
  model?: ConfiguredModel | null,
  modelId?: string | null,
): number {
  const envVal = process.env.CODEFIXER_NUM_CTX;
  if (envVal) {
    const parsed = Number.parseInt(envVal, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (model?.numCtx && Number.isFinite(model.numCtx) && model.numCtx > 0) {
    return model.numCtx;
  }
  const effectiveName = model?.name ?? modelId ?? "";
  return isSmallModel(effectiveName) ? DEFAULT_SMALL_MODEL_NUM_CTX : DEFAULT_CLOUD_MODEL_NUM_CTX;
}
