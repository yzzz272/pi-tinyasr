import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { discoverAndLoadExtensions, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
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

// A Node child simulates the runner, including on Windows. No device is opened.
const fakeRunner = `const send = (event, text) => console.log(JSON.stringify({ event, text, meter: true,
  ms: 500, peak: 0.1, audioMs: 12500, wordEndMs: 3200, gain: 32 }));
let polls = 0;
let pending = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { cmd } = JSON.parse(line);
  if (cmd === 'start') {
    polls = 0;
    send('preview', '过期预览');
    send('recording');
  }
  if (cmd === 'meter') {
    if (pending) return send('error', 'overlapping meter polls');
    const draft = ['你号', '你好', '', '旧'.repeat(80) + '最新内容'][polls++];
    if (draft !== undefined) send('preview', draft);
    if (polls === 1) {
      // Real inference can take longer than a polling interval.
      pending = true;
      setTimeout(() => { pending = false; send('meter'); }, 750);
    } else {
      send('meter');
    }
  }
  if (cmd === 'stop') {
    send('preview', '过期预览');
    send('meter');
    send('result', '你好' + process.pid);
  }
});
send('ready');
`;

test('Pi menu, shared model, live preview, final paste, process reuse and Esc', { timeout: 20000 }, async t => {
  const dir = await sandbox(t);
  const root = resolve(import.meta.dirname, '..');
  for (const file of ['index.ts', 'recorder.ts', 'store.ts', 'catalog.ts', 'platform.ts']) {
    await copyFile(join(root, file), join(dir, file));
  }
  await writeFile(join(dir, 'runner.cjs'), fakeRunner);
  const fixture = join(dir, 'fixture.ts');
  await writeFile(fixture, `
    import { fileURLToPath } from 'node:url';
    import register from './index.ts';
    import { Recorder } from './recorder.ts';
    export default pi => register(pi, new Recorder({
      executable: process.execPath,
      args: [fileURLToPath(new URL('./runner.cjs', import.meta.url))],
    }));
  `);
  const { extensions, errors } = await discoverAndLoadExtensions([fixture], dir, dir);
  assert.deepEqual(errors, []);
  const ext = extensions.find(item => item.commands.has('asr'))!;
  const command = ext.commands.get('asr')!;
  const shortcut = ext.shortcuts.get('ctrl+alt+v')!;
  const picks: string[] = [];
  const confirmations: string[] = [];
  const notices: string[] = [];
  let input: ((key: string) => unknown) | undefined;
  const escape = () => input?.('\x1b');
  let editor = '原文';
  let recording = Promise.withResolvers<void>();
  let widget: string[] | undefined;
  let renderWidget: ((width: number) => string[]) | undefined;
  const frames: string[][] = [];
  let observeWidget: ((lines: string[]) => void) | undefined;
  const nextWidget = (match: (lines: string[]) => boolean) => {
    const next = Promise.withResolvers<string[]>();
    observeWidget = lines => {
      if (match(lines)) {
        observeWidget = undefined;
        next.resolve(lines);
      }
    };
    return next.promise;
  };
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
    setWidget: (_key: string, factory?: () => { render(width: number): string[] }) => {
      renderWidget = factory?.().render;
      widget = renderWidget?.(80);
      if (!widget) return;
      frames.push(widget);
      if (widget[0].includes('录音')) recording.resolve();
      observeWidget?.(widget);
    },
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
    const firstPreview = () => nextWidget(([, draft]) => draft === '预览：你号');
    const firstDraft = firstPreview();
    await record();
    const metered = await firstDraft;
    assert.match(metered[0], /录音 0\.5 秒.*▰/);
    assert.equal(metered[1], '预览：你号');
    await nextWidget(([, draft]) => draft === '预览：你好');
    await nextWidget(([line, draft]) => line.includes('录音') && !draft);
    await nextWidget(([, draft]) => !!draft?.endsWith('最新内容'));
    assert.match(renderWidget!(18)[1], /^预览：…旧*最新内容$/);
    for (const width of [1, 5, 8, 18, 80]) {
      assert.ok(renderWidget!(width).every(line => visibleWidth(line) <= width));
    }
    assert.equal(editor, '原文', 'preview never changes the editor');
    await shortcut.handler(ctx);
    const first = await result.promise;
    assert.match(first, /^你好\d+$/);
    assert.equal(widget, undefined);
    assert.ok(frames.some(lines => lines.length === 1 && lines[0] === '正在识别…'));
    assert.ok(!frames.flat().some(line => line.includes('过期预览')));
    assert.match(notices.at(-1)!, /尾段未识别到文字/);
    await command.handler('status', ctx);
    assert.match(notices.at(-1)!, /采集 12\.5 秒 · 末词 3\.2 秒.*增益 32\.0×/);
    assert.equal(await dictate(), first, 'balanced reuses the runner');
    assert.equal(editor, '原文' + first + first);
    const beforeCancel = firstPreview();
    await record();
    await beforeCancel;
    assert.deepEqual(escape(), { consume: true });
    assert.equal(input, undefined);
    assert.equal(widget, undefined);
    assert.equal(editor, '原文' + first + first);

    await record();
    await shortcut.handler(ctx); // Esc can also discard an in-flight final result.
    assert.deepEqual(escape(), { consume: true });
    assert.equal(widget, undefined);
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
