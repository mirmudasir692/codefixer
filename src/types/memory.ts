export type MemoryCategory = "conventions" | "commands" | "preferences" | "facts";

export type MemoryEntry = {
  id: string;
  category: MemoryCategory;
  text: string;
};

export interface MemoryService {
  getFilePath(): string;
  list(category?: MemoryCategory): Promise<MemoryEntry[]>;
  add(category: MemoryCategory, text: string): Promise<string>;
  update(id: string, text: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  clear(): Promise<void>;
  search(query: string): Promise<MemoryEntry[]>;
  render(maxChars: number): Promise<string>;
}
