import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { catalog } from './catalog.ts';

export type Entry = (typeof catalog)[number];
export const MODES = ['eco', 'balanced', 'performance'] as const;
export type Mode = (typeof MODES)[number];
export type Config = { lang: string; mode: Mode };

const DEFAULT_CONFIG: Config = { lang: '', mode: 'balanced' };

export function baseDir(): string {
  return join(getAgentDir(), 'tinyasr');
}

export function modelsDir(): string {
  return join(baseDir(), 'models');
}

export function configPath(): string {
  return join(baseDir(), 'config.json');
}

export function entryFor(code: string): Entry | undefined {
  if (!code) return undefined;
  return catalog.find((entry) => entry.code === code);
}

export function installedPath(entry: Entry): string {
  return join(modelsDir(), entry.file);
}

export function sharers(entry: Entry): Entry[] {
  return catalog.filter((other) => other.file === entry.file && other.code !== entry.code);
}

export async function installed(entry: Entry): Promise<boolean> {
  try {
    const info = await stat(installedPath(entry));
    return info.isFile() && info.size === entry.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export async function installedPacks(): Promise<Set<string>> {
  const packs = new Map(catalog.map(entry => [entry.file, entry]));
  const present = new Set<string>();
  await Promise.all(Array.from(packs.values(), async entry => {
    if (await installed(entry)) present.add(entry.file);
  }));
  return present;
}

export async function loadConfig(): Promise<Config> {
  try {
    const raw = await readFile(configPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<Config>;
    const mode = MODES.includes(parsed.mode as Mode) ? (parsed.mode as Mode) : DEFAULT_CONFIG.mode;
    const lang = typeof parsed.lang === 'string' ? parsed.lang : DEFAULT_CONFIG.lang;
    return { lang, mode };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CONFIG };
    throw err;
  }
}

export async function saveConfig(config: Config): Promise<void> {
  await mkdir(baseDir(), { recursive: true });
  const target = configPath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function downloadModel(
  entry: Entry,
  onProgress: (percent: number) => void,
  signal: AbortSignal,
): Promise<void> {
  // Only the bundled catalog selects a pack. Neither config nor user input supplies a URL.
  if (!catalog.includes(entry) || !/^[a-z-]+\.tzf\.gz$/.test(entry.file)) throw new Error('Unknown model pack.');
  const url = new URL(entry.url);
  if (url.origin !== 'https://huggingface.co' ||
      !/^\/TelegramMessenger\/TinyASR\/resolve\/[a-f0-9]{40}\/models\/[a-z-]+\.tzf\.gz$/.test(url.pathname) ||
      !url.pathname.endsWith(`/${entry.file}`)) throw new Error('Invalid model download URL.');
  await mkdir(modelsDir(), { recursive: true });
  const target = installedPath(entry);
  const temporary = `${target}.${randomUUID()}.part`;
  const response = await fetch(`https://huggingface.co${url.pathname}`, { signal });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

  const hash = createHash('sha256');
  let written = 0;
  let lastPercent = -1;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      for await (const chunk of response.body) {
        written += chunk.length;
        if (written > entry.size) throw new Error('Model download exceeds the expected size.');
        await handle.writeFile(chunk);
        hash.update(chunk);
        const percent = Math.min(99, Math.floor(written / entry.size * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    if (written !== entry.size || hash.digest('hex') !== entry.sha256) {
      throw new Error('Model size or SHA-256 verification failed.');
    }
    await rename(temporary, target);
    onProgress(100);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function removeModel(entry: Entry): Promise<void> {
  await rm(installedPath(entry), { force: true });
}
