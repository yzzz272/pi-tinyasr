import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { discoverAndLoadExtensions, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { baseDir, downloadModel, entryFor, installedPath, loadConfig, modelsDir } from '../store.ts';

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'asr-fixture-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(baseDir(), join(dir, 'tinyasr'));
  return dir;
}

test('corrupt, oversized and interrupted downloads never replace an installed file', async t => {
  await sandbox(t);
  const entry = entryFor('zh-Hans')!;
  const originalSize = entry.size;
  t.after(() => { entry.size = originalSize; });
  entry.size = 3;
  await mkdir(modelsDir(), { recursive: true });
  await writeFile(installedPath(entry), 'old');
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('bad'));
  const download = () => downloadModel(entry, () => {}, new AbortController().signal);
  await assert.rejects(download(), /SHA-256/);
  fetch.mock.mockImplementation(async () => new Response('oversize'));
  await assert.rejects(download(), /大小/);
  fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('interrupted')); },
  })));
  await assert.rejects(download(), /interrupted/);
  assert.equal(await readFile(installedPath(entry), 'utf8'), 'old');
  assert.deepEqual(await readdir(modelsDir()), [entry.file]);
});

// Only the fake executable is placed in the fixture. Never open the real device.
const fakeRunner = `#!/usr/bin/env node
const send = (event, text) => console.log(JSON.stringify({ event, text }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { cmd } = JSON.parse(line);
  if (cmd === 'start') send('recording');
  if (cmd === 'stop') send('result', '你好' + process.pid);
});
send('ready');
`;

test('Pi menu, shared model, editor paste, process reuse, Esc and shutdown', { timeout: 10000 }, async t => {
  const dir = await sandbox(t);
  const root = resolve(import.meta.dirname, '..');
  for (const file of ['index.ts', 'recorder.ts', 'store.ts', 'catalog.ts']) {
    await copyFile(join(root, file), join(dir, file));
  }
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'pi-tinyasr-runner'), fakeRunner, { mode: 0o755 });
  const { extensions, errors } = await discoverAndLoadExtensions([join(dir, 'index.ts')], dir, dir);
  assert.deepEqual(errors, []);
  const ext = extensions.find(item => item.commands.has('asr'))!;
  const command = ext.commands.get('asr')!;
  const shortcut = ext.shortcuts.get('ctrl+alt+v')!;
  const picks: string[] = [];
  const confirmations: string[] = [];
  const notices: string[] = [];
  let input: ((key: string) => unknown) | undefined;
  let editor = '原文';
  let recording = Promise.withResolvers<void>();
  let result = Promise.withResolvers<string>();
  const ctx = { mode: 'tui', ui: {
    select: async (_title: string, choices: string[]) => {
      const key = picks.shift();
      if (!key) return;
      const option = choices.find(s => s.includes(key));
      assert.ok(option, key);
      return option;
    },
    confirm: async (_title: string, msg: string) => { confirmations.push(msg); return true; },
    notify: (msg: string) => notices.push(msg),
    setStatus: (_key: string, value?: string) => { if (value?.includes('录音')) recording.resolve(); },
    onTerminalInput: (cb: typeof input) => { input = cb; return () => { input = undefined; }; },
    pasteToEditor: (text: string) => { editor += text; result.resolve(text); },
  } } as unknown as ExtensionCommandContext;
  const shutdown = async () => { for (const handler of ext.handlers.get('session_shutdown')!) await handler({ reason: 'quit' }, ctx); };
  try {
    await shortcut.handler(ctx);
    assert.match(notices.pop()!, /asr/);
    const entry = entryFor('zh-Hans')!;
    await mkdir(modelsDir(), { recursive: true });
    await writeFile(installedPath(entry), '');
    await truncate(installedPath(entry), entry.size);
    picks.push('语言：', 'zh-Hans', '语言：', 'zh-Hant');
    await command.handler('', ctx);
    assert.equal((await loadConfig()).lang, 'zh-Hant');
    assert.equal(confirmations.length, 0);

    const record = async () => {
      recording = Promise.withResolvers<void>();
      result = Promise.withResolvers<string>();
      await shortcut.handler(ctx);
      await recording.promise;
    };
    const dictate = async () => {
      await record();
      await shortcut.handler(ctx);
      return result.promise;
    };
    const first = await dictate();
    assert.match(first, /^你好\d+$/);
    assert.equal(await dictate(), first, 'balanced reuses the runner');
    assert.equal(editor, '原文' + first + first);
    await record();
    assert.deepEqual(input?.('\x1b'), { consume: true });
    assert.equal(input, undefined);
    assert.equal(editor, '原文' + first + first);
    picks.push('模式：', '节省内存');
    await command.handler('', ctx);
    assert.equal((await loadConfig()).mode, 'eco');
    assert.notEqual(await dictate(), await dictate(), 'eco restarts between requests');
    picks.push('删除已安装模型', 'zh-Hans');
    await command.handler('', ctx);
    assert.match(confirmations[0], /繁体/);
    assert.equal((await loadConfig()).lang, '');
    assert.deepEqual(await readdir(modelsDir()), []);
  } finally {
    await shutdown();
  }
});
