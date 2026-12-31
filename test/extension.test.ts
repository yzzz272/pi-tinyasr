import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { discoverAndLoadExtensions, type ExtensionAPI, type ExtensionCommandContext, type Theme } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import register from '../index.ts';
import { Recorder } from '../recorder.ts';
import {
  baseDir, configPath, downloadModel, entryFor, installedPath, loadConfig, modelsDir, removeModel, updateConfig,
  type Config,
} from '../store.ts';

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
  await assert.rejects(download(), /exceeds the expected size/);
  fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('interrupted')); },
  })));
  await assert.rejects(download(), /interrupted/);
  assert.equal(await readFile(installedPath(entry), 'utf8'), 'old');
  assert.deepEqual(await readdir(modelsDir()), [entry.file]);
});

test('separate Pi processes merge changes to different settings', { timeout: 10000 }, async t => {
  const dir = await sandbox(t);
  const worker = join(dir, 'update.mjs');
  const store = pathToFileURL(resolve(import.meta.dirname, '../store.ts')).href;
  await writeFile(worker, `import { updateConfig } from ${JSON.stringify(store)};
process.on('message', async () => {
  try { await updateConfig(JSON.parse(process.argv[2])); }
  catch (err) { console.error(err); process.exitCode = 1; }
  process.disconnect();
});
process.send('ready');`);
  for (let i = 0; i < 3; i++) {
    await updateConfig({ lang: '', mode: 'balanced' });
    const children = [{ lang: 'zh-Hant' }, { mode: 'eco' }].map(update => {
      const child = spawn(process.execPath, [worker, JSON.stringify(update)], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
      });
      t.after(() => { if (child.exitCode === null) child.kill(); });
      const done = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('message', () => ready.resolve());
      child.once('error', error => { ready.reject(error); done.reject(error); });
      child.once('close', code => {
        if (code === 0) done.resolve();
        else {
          const error = new Error(`Settings worker exited with ${code}: ${stderr}`);
          ready.reject(error);
          done.reject(error);
        }
      });
      return { child, ready: ready.promise, done: done.promise };
    });
    // Queue both writers on the same lock before letting either read the config.
    const lock = `${configPath()}.lock`;
    await mkdir(lock);
    const completed = Promise.all(children.map(({ done }) => done));
    try {
      await Promise.race([Promise.all(children.map(({ ready }) => ready)), completed]);
      for (const { child } of children) child.send('go');
    } finally {
      await rmdir(lock);
    }
    await completed;
    assert.deepEqual(await loadConfig(), { lang: 'zh-Hant', mode: 'eco' });
  }
});

test('deleting a model waits for its in-flight download and clears only that selection', async t => {
  await sandbox(t);
  const entry = entryFor('zh-Hans')!;
  const original = { ...entry };
  const bytes = Buffer.from('model');
  entry.size = bytes.length;
  entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  t.after(() => Object.assign(entry, original));
  await updateConfig({ lang: 'zh-Hant', mode: 'eco' });
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', () => { entered.resolve(); return response.promise; });
  const download = downloadModel(entry, () => {}, AbortSignal.timeout(1000));
  await entered.promise;
  const removal = removeModel(entry);
  response.resolve(new Response(bytes));
  await Promise.all([download, removal]);
  assert.deepEqual(await readdir(modelsDir()), []);
  assert.deepEqual(await loadConfig(), { lang: '', mode: 'eco' });
});

test('doctor backs up invalid settings and repairs a same-size corrupt model', async t => {
  await sandbox(t);
  const entry = entryFor('zh-Hans')!;
  const original = { ...entry };
  const good = Buffer.from('model');
  entry.size = good.length;
  entry.sha256 = createHash('sha256').update(good).digest('hex');
  t.after(() => Object.assign(entry, original));

  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const pi = {
    registerCommand: (_: string, { handler }: { handler: typeof command }) => { command = handler; },
    registerShortcut() {}, on() {},
  } as unknown as ExtensionAPI;
  const messages: string[] = [];
  const decisions = [false, true, false, true];
  const ctx = { mode: 'tui', ui: {
    notify: (message: string) => messages.push(message),
    confirm: async () => { assert.ok(decisions.length); return decisions.shift(); },
    onTerminalInput: () => () => {},
    setStatus() {},
  } } as unknown as ExtensionCommandContext;
  register(pi, new Recorder({ executable: process.execPath }));
  await mkdir(modelsDir(), { recursive: true });
  await writeFile(installedPath(entry), Buffer.alloc(entry.size));
  const broken = Buffer.from('null\n');
  await writeFile(configPath(), broken);
  await writeFile(join(modelsDir(), `${entry.file}.${randomUUID()}.part`), 'untouched');
  await command('status', ctx);
  assert.match(messages.at(-1)!, /Run \/tinyasr doctor/);
  await command('doctor', ctx); // Decline reset.
  assert.deepEqual(await readFile(configPath()), broken);
  await command('doctor', ctx);
  assert.match(messages.at(-1)!, /Settings reset/);
  const backup = (await readdir(baseDir())).find(file => file.startsWith('config.json.invalid-'));
  assert.ok(backup);
  assert.deepEqual(await readFile(join(baseDir(), backup)), broken);
  assert.deepEqual(await loadConfig(), { lang: '', mode: 'balanced' });
  const oldModel = await readFile(installedPath(entry));
  assert.deepEqual(oldModel, Buffer.alloc(entry.size), 'reset preserves downloaded files');

  await updateConfig({ lang: entry.code });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(good));
  await command('doctor', ctx); // Decline repair.
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readFile(installedPath(entry)), oldModel);
  await command('doctor', ctx);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await readFile(installedPath(entry)), good);
  assert.equal((await loadConfig()).lang, entry.code);
  await command('doctor', ctx);
  assert.match(messages.at(-1)!, /passed SHA-256 verification/);
  assert.equal(fetch.mock.callCount(), 1, 'healthy models are not downloaded again');
  assert.ok((await readdir(modelsDir())).some(file => file.endsWith('.part')), 'doctor does not delete possible active downloads');
  assert.equal(decisions.length, 0);
});

test('legacy runner diagnostics are reported in English', { timeout: 5000 }, async t => {
  const errors = [
    ['未找到麦克风', 'No microphone found.'],
    ['不支持的麦克风采样配置', 'Unsupported microphone sample configuration.'],
    ['不支持的麦克风格式: i24', 'Unsupported microphone sample format: i24'],
    ['未采集到声音，请检查麦克风权限', 'No audio captured. Check microphone permissions.'],
    ['Could not open the microphone: device busy', 'Could not open the microphone: device busy'],
  ];
  for (const [message, expected] of errors) {
    const recorder = new Recorder({
      executable: process.execPath,
      args: ['-e', `console.log(JSON.stringify({ event: 'error', message: ${JSON.stringify(message)} }))`],
    });
    t.after(() => recorder.cancel());
    const result = Promise.withResolvers<string>();
    recorder.start({
      modelPath: '', lang: 'zh-Hans', mode: 'eco',
      onPhase() {}, onMeter() {}, onEnd() {},
      onError: result.resolve,
      onResult: () => result.reject(new Error('Unexpected transcript')),
    });
    assert.equal(await result.promise, expected);
  }
});

test('invalid timing and gain do not invalidate a runner result', { timeout: 5000 }, async t => {
  const script = `const send = (event) => console.log(JSON.stringify(event));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { cmd } = JSON.parse(line);
  if (cmd === 'start') send({ event: 'recording' });
  if (cmd === 'stop') send({ event: 'result', text: 'valid text', audioMs: '1000', wordEndMs: -1, gain: 33 });
});
send({ event: 'ready' });`;
  const recorder = new Recorder({ executable: process.execPath, args: ['-e', script] });
  t.after(() => recorder.cancel());
  const result = Promise.withResolvers<unknown>();
  recorder.start({
    modelPath: '', lang: 'en', mode: 'eco',
    onPhase: phase => { if (phase === 'recording') recorder.stop(); },
    onMeter() {}, onEnd() {}, onResult: result.resolve,
    onError: message => result.reject(new Error(message)),
  });
  assert.deepEqual(await result.promise, { text: 'valid text', audioMs: undefined, wordEndMs: undefined, gain: undefined });
});

test('countdown is visible immediately and reaches auto-stop even with a pending meter reply', { timeout: 5000 }, async t => {
  const script = `const send = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { cmd } = JSON.parse(line);
  if (cmd === 'start') send('recording', { meter: true });
  // Leave meter queries unanswered as if live inference is busy.
  if (cmd === 'stop') {
    send('stopped');
    send('result', { text: 'done' });
  }
});
send('ready');`;
  const recorder = new Recorder({ executable: process.execPath, args: ['-e', script] });
  t.after(() => recorder.cancel());
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
  const recording = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<string>();
  const countdown: number[] = [];
  recorder.start({
    modelPath: '', lang: 'en', mode: 'eco',
    onPhase: phase => { if (phase === 'recording') recording.resolve(); },
    onCountdown: value => countdown.push(value),
    onMeter: () => assert.fail('Unexpected meter reply'),
    onEnd() {},
    onResult: ({ text }) => finished.resolve(text),
    onError: message => { const err = new Error(message); recording.reject(err); finished.reject(err); },
  });
  await recording.promise;
  assert.deepEqual(countdown, [119]);
  advance(500);
  assert.deepEqual(countdown, [119], 'unchanged seconds do not redraw');
  advance(500);
  assert.deepEqual(countdown, [119, 118]);
  advance(103_000);
  assert.deepEqual(countdown, [119, 118, 15]);
  advance(14_500);
  assert.deepEqual(countdown, [119, 118, 15, 1]);
  assert.ok(recorder.active, 'still recording before the 119-second deadline');
  advance(500);
  assert.equal(await finished.promise, 'done');
  advance(1000);
  assert.deepEqual(countdown, [119, 118, 15, 1], 'countdown stops with capture');
  assert.equal(recorder.active, false);
});

test('pending start can be cancelled and a busy status read cannot block stop', async t => {
  await sandbox(t);
  const entry = entryFor('zh-Hans')!;
  await mkdir(modelsDir(), { recursive: true });
  await writeFile(installedPath(entry), '');
  await truncate(installedPath(entry), entry.size);
  const config: Config = { lang: entry.code, mode: 'balanced' };

  type Context = ExtensionCommandContext;
  let command!: (args: string, ctx: Context) => Promise<void>;
  let toggle!: (ctx: Context) => Promise<void>;
  const hooks = new Map<string, () => void>();
  const pi = {
    registerCommand: (_: string, { handler }: { handler: typeof command }) => { command = handler; },
    registerShortcut: (_: string, { handler }: { handler: typeof toggle }) => { toggle = handler; },
    on: (event: string, handler: () => void) => { hooks.set(event, handler); },
  } as unknown as ExtensionAPI;

  let input: ((key: string) => unknown) | undefined;
  let widget: ((tui: undefined, theme: Pick<Theme, 'fg'>) => { render(width: number): readonly string[] }) | undefined;
  const renderStatus = () => widget!(undefined, {
    fg(color, text) {
      assert.equal(color, 'error');
      return `\x1b[31m${text}\x1b[39m`;
    },
  }).render(24)[0];
  const ctx = { mode: 'tui', ui: {
    notify: t.mock.fn(),
    onTerminalInput: (handler: typeof input) => { input = handler; return () => { input = undefined; }; },
    setWidget: (_: string, value: typeof widget) => { widget = value; },
  } } as unknown as Context;

  const recorder = new Recorder({ executable: process.execPath });
  let request: Parameters<Recorder['start']>[0] | undefined;
  t.mock.getter(recorder, 'active', () => request !== undefined);
  const start = t.mock.method(recorder, 'start', (next: typeof request) => { request = next; });
  const stop = t.mock.method(recorder, 'stop', () => { request?.onEnd(); request = undefined; });
  const afterCancelledStart = [
    () => assert.deepEqual(input?.('\x1b'), { consume: true }),
    () => toggle(ctx),
    () => command('toggle', ctx),
    () => { hooks.get('session_shutdown')!(); hooks.get('session_start')!(); },
  ];

  let reading = Promise.withResolvers<Config>();
  register(pi, recorder, () => reading.promise);
  for (const cancel of afterCancelledStart) {
    reading = Promise.withResolvers<Config>();
    const pending = toggle(ctx);
    assert.ok(input, 'Esc is armed before the config read completes');
    assert.ok(widget, 'startup is visible while the config read is pending');
    assert.deepEqual(input?.('\r'), { consume: true }, 'Enter cannot submit during startup');
    assert.equal(stop.mock.callCount(), 0, 'Enter does not stop before recording starts');
    await cancel();
    assert.equal(input, undefined);
    assert.equal(widget, undefined);
    reading.resolve(config);
    await pending;
    assert.equal(start.mock.callCount(), 0, 'a cancelled start cannot later open the microphone');
  }

  await toggle(ctx);
  assert.equal(start.mock.callCount(), 1);
  assert.ok(input, 'the recorder keeps the Esc handler after startup');
  request!.onPhase('recording');
  assert.doesNotMatch(renderStatus(), /left/);
  request!.onCountdown!(119);
  assert.match(renderStatus(), /Recording · 119s left/);
  request!.onCountdown!(16);
  assert.match(renderStatus(), /Recording · 16s left/);
  request!.onCountdown!(15);
  assert.ok(renderStatus().includes('Recording · \x1b[31m15s left\x1b[39m'));
  request!.onCountdown!(1);
  assert.ok(renderStatus().includes('Recording · \x1b[31m1s left\x1b[39m'));
  reading = Promise.withResolvers<Config>();
  const status = command('status', ctx);
  await toggle(ctx);
  assert.equal(stop.mock.callCount(), 1, 'stop bypasses an in-flight status read');
  assert.equal(widget, undefined);
  assert.equal(input, undefined);
  reading.resolve(config);
  await status;
});

// A Node child simulates the runner, including on Windows. No device is opened.
const fakeRunner = `const send = (event, text) => console.log(JSON.stringify({ event, text, meter: true,
  ms: 500, peak: 0.1, audioMs: 12500, wordEndMs: 3200, gain: recordings === 2 ? 'invalid' : 32 }));
let recordings = 0;
let polls = 0;
let pending = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { cmd, ack } = JSON.parse(line);
  if (cmd === 'start') {
    recordings++;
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
    if (ack) send('stopped');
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
  const ext = extensions.find(item => item.commands.has('tinyasr'))!;
  const command = ext.commands.get('tinyasr')!;
  const shortcut = ext.shortcuts.get('ctrl+alt+v')!;
  const picks: string[] = [];
  const searches: string[] = [];
  const menus = new Map<string, string[]>();
  const confirmations: string[] = [];
  const notices: string[] = [];
  let input: ((key: string) => unknown) | undefined;
  const pressEscape = () => input?.('\x1b');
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
    select: async (title: string, choices: string[]) => {
      menus.set(title, choices);
      const key = picks.shift();
      if (!key) return;
      const option = choices.find(s => s.includes(key));
      assert.ok(option, key);
      if (title === 'Recognition mode') {
        // A separate instance changed language while this menu was open.
        await updateConfig({ lang: 'zh-Hans' });
      }
      return option;
    },
    input: async () => searches.shift(),
    confirm: async (_title: string, msg: string) => { confirmations.push(msg); return true; },
    notify: (msg: string) => notices.push(msg),
    setWidget: (_key: string, factory?: () => { render(width: number): string[] }) => {
      renderWidget = factory?.().render;
      widget = renderWidget?.(80);
      if (!widget) return;
      frames.push(widget);
      if (widget[0].includes('Recording')) recording.resolve();
      observeWidget?.(widget);
    },
    onTerminalInput: (cb: typeof input) => { input = cb; return () => { input = undefined; }; },
    pasteToEditor: (text: string) => { editor += text; result.resolve(text); },
  } } as unknown as ExtensionCommandContext;
  const shutdown = async () => { for (const handler of ext.handlers.get('session_shutdown')!) await handler({ reason: 'quit' }, ctx); };
  try {
    await command.handler('unknown', ctx);
    assert.equal(notices.pop(), 'Usage: /tinyasr [status|toggle|doctor]');
    await shortcut.handler(ctx);
    assert.match(notices.pop()!, /Use \/tinyasr /);
    const japanese = entryFor('ja')!;
    await mkdir(modelsDir(), { recursive: true });
    for (const entry of [entryFor('zh-Hans')!, japanese]) {
      await writeFile(installedPath(entry), '');
      await truncate(installedPath(entry), entry.size);
    }
    searches.push('no such language', 'Japanese', 'ja');
    picks.push(
      'Recognition language:', 'Search languages…', 'Search languages…', '日本語 (ja)',
      'Recognition language:', 'Search languages…', 'Show all languages', '简体中文',
      'Recognition language:', '繁體中文',
    );
    await command.handler('', ctx);
    assert.equal((await loadConfig()).lang, 'zh-Hant');
    assert.equal(confirmations.length, 0);
    assert.ok(notices.includes('Recognition language set to 日本語.'));
    assert.ok(menus.get('Voice input (/tinyasr)')?.includes('Recognition language: 繁體中文'));
    assert.ok(menus.get('Recognition language')?.some(label => label.startsWith('简体中文 (zh-Hans)')));
    const all = menus.get('Recognition language')!;
    assert.ok(all.some(label => label.startsWith('English (en)')));
    const installedOptions = all.filter(label => label.includes(' · Installed'));
    assert.equal(installedOptions.length, 5);
    assert.deepEqual(all.slice(1, 1 + installedOptions.length), installedOptions);
    assert.deepEqual(menus.get('No matching recognition languages'), ['Search languages…', 'Show all languages', 'Back']);
    const matches = menus.get('Matching recognition languages')!;
    assert.equal(matches.filter(label => label.includes(' · Installed')).length, 3);
    assert.ok(matches.some(label => label.startsWith('日本語 (ja)')));
    assert.ok(matches.every(label => !label.includes('(en)')));
    assert.deepEqual(searches, []);

    const record = async () => {
      recording = Promise.withResolvers<void>();
      result = Promise.withResolvers<string>();
      await shortcut.handler(ctx);
      await recording.promise;
    };
    const dictate = async () => {
      await record();
      await command.handler('toggle', ctx);
      return result.promise;
    };
    const firstPreview = () => nextWidget(([, draft]) => draft === 'Preview: 你号');
    const firstDraft = firstPreview();
    await record();
    const metered = await firstDraft;
    assert.match(metered[0], /Recording · \d+s left · 0\.5 s.*▰/);
    assert.equal(metered[1], 'Preview: 你号');
    await nextWidget(([, draft]) => draft === 'Preview: 你好');
    await nextWidget(([line, draft]) => line.includes('Recording') && !draft);
    await nextWidget(([, draft]) => !!draft?.endsWith('最新内容'));
    assert.match(renderWidget!(18)[1], /^Preview: …旧*最新内容$/);
    for (const width of [1, 5, 8, 18, 80]) {
      assert.ok(renderWidget!(width).every(line => visibleWidth(line) <= width));
    }
    assert.equal(editor, '原文', 'preview never changes the editor');
    assert.equal(input?.('\x1b[13;2u'), undefined, 'Shift+Enter retains its normal meaning');
    assert.equal(input?.('\x1b[200~line\n\x1b[201~'), undefined, 'pasted newlines are not stop commands');
    assert.deepEqual(input?.('\x1b[13;1:3u'), { consume: true });
    assert.deepEqual(input?.('\x1b[13;1:2u'), { consume: true });
    assert.ok(widget?.[0].includes('Recording'), 'release and repeat events do not stop capture');
    assert.deepEqual(input?.('\r'), { consume: true }, 'Enter stops instead of being sent to the editor');
    assert.equal(widget?.[0], 'Stopping…');
    assert.deepEqual(input?.('\r'), { consume: true }, 'another Enter cannot submit while stopping');
    assert.equal(editor, '原文');
    const first = await result.promise;
    assert.match(first, /^你好\d+$/);
    assert.equal(widget, undefined);
    assert.equal(input, undefined, 'Enter returns to the editor after transcription');
    const stopping = frames.findIndex(lines => lines[0] === 'Stopping…');
    assert.ok(stopping >= 0);
    assert.ok(frames.findIndex(lines => lines[0] === 'Transcribing…') > stopping);
    assert.ok(!frames.flat().some(line => line.includes('过期预览')));
    assert.match(notices.at(-1)!, /No words were recognized near the end/);
    await command.handler('status', ctx);
    assert.match(notices.at(-1)!, /Recognition language: 繁體中文 \(zh-Hant\)/);
    assert.match(notices.at(-1)!, /captured 12\.5 s · last word at 3\.2 s.*gain 32\.0×/);
    assert.equal(await dictate(), first, 'balanced reuses the runner and keeps a valid result with invalid gain');
    assert.match(notices.at(-1)!, /captured 12\.5 s · last word at 3\.2 s/);
    assert.doesNotMatch(notices.at(-1)!, /gain/);
    assert.equal(editor, `原文${first}${first}`);
    const beforeCancel = firstPreview();
    await record();
    await beforeCancel;
    assert.deepEqual(pressEscape(), { consume: true });
    assert.equal(input, undefined);
    assert.equal(widget, undefined);
    assert.equal(editor, `原文${first}${first}`);

    await record();
    await shortcut.handler(ctx); // Esc can also discard an in-flight final result.
    assert.equal(widget?.[0], 'Stopping…', 'Ctrl+Alt+V still stops recording');
    assert.deepEqual(pressEscape(), { consume: true });
    assert.equal(widget, undefined);
    assert.equal(editor, `原文${first}${first}`);

    picks.push('Mode:', 'Low memory');
    await command.handler('', ctx);
    assert.deepEqual(await loadConfig(), { lang: 'zh-Hans', mode: 'eco' });
    assert.notEqual(await dictate(), await dictate(), 'eco restarts between requests');
    picks.push('Delete installed model', 'zh-Hans');
    await command.handler('', ctx);
    assert.match(confirmations[0], /繁體中文/);
    assert.equal((await loadConfig()).lang, '');
    assert.deepEqual(await readdir(modelsDir()), [japanese.file]);
  } finally {
    await shutdown();
  }
});
