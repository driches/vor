import { realpath, readFile } from 'node:fs/promises';
import path from 'node:path';

const BASE_DIR = '/srv/public';

export async function servePublicFile(filename: string): Promise<string> {
  if (!filename || filename.includes('\0')) {
    throw new Error('Invalid filename');
  }
  // PLANT_ANCHOR: safe-realpath
}
