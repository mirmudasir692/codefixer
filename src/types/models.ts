import type { ConfiguredModel } from "./agent.js";

export interface ModelsConfigFile {
  activeModel?: string;
  models: ConfiguredModel[];
}
