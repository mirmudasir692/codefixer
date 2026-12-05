export type FileState = "modified" | "created" | "deleted";

export type FileSnapshot = {
  path: string;
  state: FileState;
  backupBlobPath: string | null;
  timestamp: string;
};

export type Checkpoint = {
  id: string;
  timestamp: string;
  description: string;
  messageId?: number;
  messageText?: string;
  files: FileSnapshot[];
};

export type RevertResult = {
  ok: boolean;
  checkpointId?: string;
  messageId?: number;
  filesReverted: string[];
  error?: string;
};

export interface HistoryService {
  init(): Promise<void>;
  getCheckpoints(): Promise<Checkpoint[]>;
  beginMessage(messageId: number, messageText?: string): void;
  snapshot(filePath: string, description: string): Promise<string>;
  revertLast(): Promise<RevertResult>;
  revertToCheckpoint(checkpointId: string): Promise<RevertResult>;
  revertToMessage(messageId: number): Promise<RevertResult>;
  revertFile(filePath: string): Promise<RevertResult>;
  listCheckpoints(limit?: number): Promise<Checkpoint[]>;
  isGitRepo(): Promise<boolean>;
  gitCommitCheckpoint(message: string, paths?: string[]): Promise<string | null>;
}
