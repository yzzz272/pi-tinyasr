// Test the actual OS-specific executable and model without using an audio device.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runnerFile } from '../platform.ts';
import { downloadModel, entryFor, installedPath } from '../store.ts';

const binary = runnerFile();
assert.ok(binary, 'unsupported smoke-test platform');
const executable = fileURLToPath(new URL(`../${binary}`, import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'tinyasr-native-smoke-'));
try {
  process.env.PI_CODING_AGENT_DIR = temp;
  const entry = entryFor('zh-Hans');
  assert.ok(entry, 'missing zh-Hans catalog entry');
  const model = process.env.TINYASR_SMOKE_MODEL ?? installedPath(entry);
  if (!process.env.TINYASR_SMOKE_MODEL) await downloadModel(entry, () => {}, AbortSignal.timeout(120_000));

  const args = [model, entry.code];
  const pcm = join(temp, 'silence.pcm');
  writeFileSync(pcm, Buffer.alloc(32_000)); // 1 s, mono i16LE at 16 kHz
  const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000 };
  const result = JSON.parse(execFileSync(executable, [...args, '--pcm', pcm], options));
  assert.deepEqual([result.event, result.audioMs, result.text], ['result', 1000, '']);

  const lines = execFileSync(executable, args, { ...options, input: '{"cmd":"cancel"}\n' });
  assert.deepEqual(lines.trim().split('\n').map(line => JSON.parse(line).event), ['ready', 'cancelled']);
  console.log(`Model, PCM and JSONL smoke test passed for ${process.platform}/${process.arch}.`);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
