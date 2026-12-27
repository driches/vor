/**
 * Pure filesystem-probe port injected into `src/architecture/imports.ts` so
 * import resolution remains free of direct `node:fs` imports.
 */

export interface WorkspaceDirEntry {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface WorkspaceFsProbe {
  readTextSync(absPath: string): string | null;
  existsSync(absPath: string): boolean;
  isFileSync(absPath: string): boolean;
  readdirSync(absPath: string): WorkspaceDirEntry[];
}
