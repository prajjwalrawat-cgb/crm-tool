import 'server-only';

import { readFileSync } from 'node:fs';
import path from 'node:path';

export type LoadedPrompt = { text: string; version: string };

const cache = new Map<string, LoadedPrompt>();

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * Read a prompt file under src/lib/ai-teammates/ (e.g. 'vedaa/prompts/research.md').
 * The file starts with `---\nversion: vedaa-research@1\n---`; the version is
 * stored on every agent run, so bump it whenever the prompt text changes.
 * Files are traced into the server bundle via next.config outputFileTracingIncludes.
 */
export function loadPrompt(relPath: string): LoadedPrompt {
  const hit = cache.get(relPath);
  if (hit) return hit;
  const file = path.join(process.cwd(), 'src', 'lib', 'ai-teammates', relPath);
  const raw = readFileSync(file, 'utf8');
  const m = FRONT_MATTER.exec(raw);
  const version = m?.[1]?.match(/^version:\s*(\S+)\s*$/m)?.[1];
  if (!m || !version) throw new Error(`Prompt ${relPath} is missing "version:" front matter`);
  const prompt = { text: raw.slice(m[0].length).trim(), version };
  cache.set(relPath, prompt);
  return prompt;
}
