import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

export class InvalidConfigError extends Error {
  constructor() { super('Invalid TinyASR configuration.'); }
}

function parseConfig(raw: string): Config {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new InvalidConfigError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidConfigError();
  const parsed = value as Partial<Config>;
  const mode = MODES.includes(parsed.mode as Mode) ? (parsed.mode as Mode) : DEFAULT_CONFIG.mode;
  const lang = typeof parsed.lang === 'string' ? parsed.lang : DEFAULT_CONFIG.lang;
  return { lang, mode };
}

export async function loadConfig(): Promise<Config> {
  try {
    return parseConfig(await readFile(configPath(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CONFIG };
    throw err;
  }
}

// Never steal a held lock: it may belong to another live Pi process. Time out
// rather than blocking indefinitely if a process was interrupted while writing.
async function locked<T>(path: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + 5000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(path, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (performance.now() >= deadline) throw new Error(`TinyASR is busy: ${path}`);
      await delay(50, undefined, { signal });
    }
  }
  try {
    signal?.throwIfAborted();
    return await action();
  } finally {
    await rmdir(path);
  }
}

async function withConfigLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  await mkdir(baseDir(), { recursive: true });
  return locked(`${configPath()}.lock`, action, signal);
}

async function withModelLock<T>(entry: Entry, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!catalog.includes(entry) || !/^[a-z-]+\.tzf\.gz$/.test(entry.file)) throw new Error('Unknown model pack.');
  await mkdir(modelsDir(), { recursive: true });
  return locked(`${installedPath(entry)}.lock`, action, signal);
}

async function saveConfig(config: Config): Promise<void> {
  const target = configPath();
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function updateConfig(changes: Partial<Config>, signal?: AbortSignal): Promise<boolean> {
  return withConfigLock(async () => {
    const current = await loadConfig();
    signal?.throwIfAborted();
    const next = { lang: changes.lang ?? current.lang, mode: changes.mode ?? current.mode };
    if (next.lang === current.lang && next.mode === current.mode) return false;
    await saveConfig(next);
    return true;
  }, signal);
}

export async function backupAndResetConfig(): Promise<string | undefined> {
  return withConfigLock(async () => {
    let broken: Buffer;
    try { broken = await readFile(configPath()); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      parseConfig(broken.toString('utf8'));
      return undefined; // It is no longer broken; preserve the newer settings.
    } catch (err) {
      if (!(err instanceof InvalidConfigError)) throw err;
    }
    const backup = `${configPath()}.invalid-${randomUUID()}`;
    await writeFile(backup, broken, { flag: 'wx', mode: 0o600 });
    await saveConfig(DEFAULT_CONFIG);
    return backup;
  });
}

async function listDir(path: string): Promise<string[]> {
  try { return await readdir(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export async function recoveryArtifacts(): Promise<string[]> {
  const [base, models] = await Promise.all([listDir(baseDir()), listDir(modelsDir())]);
  return [
    ...base.filter(name => /^config\.json(?:\.lock|\.[a-f\d-]{36}\.tmp)$/.test(name)).map(name => join(baseDir(), name)),
    ...models.filter(name => /^[a-z-]+\.tzf\.gz(?:\.lock|\.[a-f\d-]{36}\.part)$/.test(name)).map(name => join(modelsDir(), name)),
  ];
}

export async function selectModel(entry: Entry, signal?: AbortSignal): Promise<boolean> {
  return withModelLock(entry, async () => {
    if (!await installed(entry)) throw new Error('This model is no longer installed. Select it again to download it.');
    return updateConfig({ lang: entry.code }, signal);
  }, signal);
}

export async function checkModel(entry: Entry): Promise<'valid' | 'missing' | 'corrupt'> {
  return withModelLock(entry, async () => {
    const path = installedPath(entry);
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size !== entry.size) return 'corrupt';
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of createReadStream(path)) {
        bytes += chunk.length;
        if (bytes > entry.size) return 'corrupt';
        hash.update(chunk);
      }
      return bytes === entry.size && hash.digest('hex') === entry.sha256 ? 'valid' : 'corrupt';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw err;
    }
  });
}

export async function downloadModel(
  entry: Entry,
  onProgress: (percent: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return withModelLock(entry, () => fetchModel(entry, onProgress, signal), signal);
}

async function fetchModel(
  entry: Entry,
  onProgress: (percent: number) => void,
  signal: AbortSignal,
): Promise<void> {
  // withModelLock only accepts entries from the bundled catalog.
  const url = new URL(entry.url);
  if (url.origin !== 'https://huggingface.co' ||
      !/^\/TelegramMessenger\/TinyASR\/resolve\/[a-f0-9]{40}\/models\/[a-z-]+\.tzf\.gz$/.test(url.pathname) ||
      !url.pathname.endsWith(`/${entry.file}`)) throw new Error('Invalid model download URL.');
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
  // When touching both, take the model lock before the config lock.
  await withModelLock(entry, () => withConfigLock(async () => {
    const config = await loadConfig();
    await rm(installedPath(entry), { force: true });
    if (entryFor(config.lang)?.file === entry.file) await saveConfig({ ...config, lang: '' });
  }));
}
