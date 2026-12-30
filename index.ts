import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { catalog } from './catalog.ts';
import {
  baseDir,
  downloadModel,
  entryFor,
  installed,
  installedPacks,
  installedPath,
  loadConfig,
  MODES,
  removeModel,
  saveConfig,
  sharers,
  type Config,
  type Entry,
  type Mode,
} from './store.ts';
import { Recorder } from './recorder.ts';
import {
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';

const modeLabels: Record<Mode, string> = {
  eco: '节省内存 · 识别后立即退出',
  balanced: '平衡 · 空闲 60 秒后退出',
  performance: '常驻 · 首次使用后保留模型',
};
const stopHint = 'Ctrl+Alt+V 结束 · Esc 取消';
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;

function onEscape(ctx: ExtensionContext, cancel: () => void) {
  return ctx.ui.onTerminalInput(data => {
    if (!matchesKey(data, 'escape')) return;
    cancel();
    return { consume: true };
  });
}

function showRecording(ctx: ExtensionContext, status: string, draft = '') {
  ctx.ui.setWidget('tinyasr', () => ({
    invalidate() {},
    render(width) {
      const lines = [truncateToWidth(status, width, '…')];
      const prefix = '预览：';
      const space = width - visibleWidth(prefix);
      if (!draft || space <= 0) return lines;
      const columns = visibleWidth(draft);
      const tail = columns <= space ? draft : '…' + sliceByColumn(draft, columns - space + 1, space - 1, true);
      return [...lines, prefix + tail];
    },
  }));
}

export default function register(pi: ExtensionAPI, recorder = new Recorder()): void {
  let busy = false;
  let shutdown = false;
  let download: AbortController | undefined;
  let lastSummary: string | undefined;

  async function toggle(ctx: ExtensionContext) {
    if (recorder.active) return recorder.stop();
    if (!recorder.supported) {
      return ctx.ui.notify('此平台不支持语音输入（支持 macOS arm64、Windows x64、Linux x64）', 'warning');
    }
    const config = await loadConfig();
    const entry = entryFor(config.lang);
    if (!entry || !await installed(entry)) {
      ctx.ui.notify('请先用 /asr 选择并下载语音模型', 'warning');
      return;
    }
    if (shutdown) return;
    const unsubscribe = onEscape(ctx, () => recorder.cancel());
    let started = 0;
    let elapsedMs = 0;
    let draft = '';
    recorder.start({
      modelPath: installedPath(entry),
      lang: entry.code,
      mode: config.mode,
      onPhase(phase) {
        if (phase === 'recording') {
          started = performance.now();
          showRecording(ctx, `● 录音 · ${entry.name} · ${stopHint}`);
        } else if (phase === 'transcribing') {
          elapsedMs = performance.now() - started;
          showRecording(ctx, '正在识别…');
        } else {
          showRecording(ctx, '正在启动语音输入…');
        }
      },
      onMeter({ ms, peak, sentAt, preview }) {
        if (preview !== undefined) draft = replaceControlCharacters(stripTerminalSequences(preview)).trim();
        const bars = Math.max(0, Math.min(8, Math.ceil(8 + 3 * Math.log10(peak || 1e-6))));
        const level = '▰'.repeat(bars) + '▱'.repeat(8 - bars);
        // Recognition happens after the native capture snapshot.
        const hint = sentAt - started - ms > 1800 ? '采集落后，请检查麦克风' : stopHint;
        showRecording(ctx, `● 录音 ${seconds(ms)}  ${level}  ${hint}`, draft);
      },
      onEnd() {
        unsubscribe();
        ctx.ui.setWidget('tinyasr', undefined);
      },
      onError: message => ctx.ui.notify(message, 'error'),
      onResult({ text, audioMs, wordEndMs, gain }) {
        const finalText = text.trim();
        if (audioMs !== undefined && wordEndMs !== undefined) {
          lastSummary = `上次：计时 ${seconds(elapsedMs)} · 采集 ${seconds(audioMs)} · 末词 ${seconds(wordEndMs)} · ${finalText.length} 字符`;
          if (gain !== undefined) lastSummary += ` · 增益 ${gain.toFixed(1)}×`;
          if (elapsedMs - audioMs > 1800) ctx.ui.notify(`采集时长不足。${lastSummary}`, 'warning');
          else if (audioMs - wordEndMs > 3500) ctx.ui.notify(`尾段未识别到文字。${lastSummary}`, 'info');
        }
        if (finalText) ctx.ui.pasteToEditor(finalText);
        else ctx.ui.notify('未识别到语音内容', 'info');
      },
    });
  }

  async function activateLanguage(ctx: ExtensionContext, config: Config, entry: Entry): Promise<void> {
    if (config.lang === entry.code) {
      ctx.ui.notify(`已在使用 ${entry.name}`, 'info');
      return;
    }
    recorder.cancel();
    await saveConfig({ ...config, lang: entry.code });
    ctx.ui.notify(`语音语言已切换为 ${entry.name}`, 'info');
  }

  async function chooseLanguage(ctx: ExtensionContext, config: Config): Promise<void> {
    const packs = await installedPacks();
    const options = catalog.map(entry => {
      const model = packs.has(entry.file) ? '已安装' : `${(entry.size / 1e6).toFixed(1)} MB`;
      const current = config.lang === entry.code ? ' · 当前' : '';
      return `${entry.name}（${entry.code}） · ${model}${current}`;
    });
    options.push('返回');

    const pick = await ctx.ui.select('选择语音语言', options);
    if (pick === undefined || pick === '返回') return;
    const entry = catalog[options.indexOf(pick)];
    if (!entry) return;

    if (await installed(entry)) {
      await activateLanguage(ctx, config, entry);
      return;
    }

    const megabytes = (entry.size / 1e6).toFixed(1);
    const confirmed = await ctx.ui.confirm(
      `下载 ${entry.name} 语音模型`,
      `需要下载 ${megabytes} MB，保存到 ${installedPath(entry)}。是否继续？`,
    );
    if (!confirmed) return;

    const controller = new AbortController();
    download = controller;
    const unsubscribe = onEscape(ctx, () => controller.abort());
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      const progress = (percent: number) => ctx.ui.setStatus('asr', `下载 ${entry.name} ${percent}% · Esc 取消`);
      progress(0);
      await downloadModel(entry, progress, signal);
      if (!signal.aborted) await activateLanguage(ctx, config, entry);
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      unsubscribe();
      download = undefined;
      ctx.ui.setStatus('asr', undefined);
    }
  }

  async function chooseMode(ctx: ExtensionContext, config: Config): Promise<void> {
    const options = MODES.map(mode => modeLabels[mode]);
    const pick = await ctx.ui.select('语音识别模式', options);
    if (pick === undefined) return;
    const mode = MODES[options.indexOf(pick)];
    if (!mode) return;
    recorder.cancel();
    await saveConfig({ ...config, mode });
    ctx.ui.notify(`模式已设为 ${modeLabels[mode]}`, 'info');
  }

  async function removeLanguage(ctx: ExtensionContext): Promise<void> {
    const config = await loadConfig();
    const packs = await installedPacks();
    const local = catalog.filter(entry => packs.has(entry.file));
    if (!local.length) {
      ctx.ui.notify('没有已安装的模型', 'info');
      return;
    }
    const options = [...local.map(entry => `${entry.name}（${entry.code}）`), '返回'];
    const pick = await ctx.ui.select('删除已安装模型', options);
    if (pick === undefined || pick === '返回') return;
    const entry = local[options.indexOf(pick)];
    if (!entry) return;

    const shared = sharers(entry);
    const message = shared.length > 0
      ? `模型包 ${entry.file} 同时供 ${shared.map((item) => item.name).join('、')} 使用，删除后这些语言也会失效。确认删除？`
      : `删除 ${entry.name} 的本地模型文件 ${entry.file}？`;
    if (!(await ctx.ui.confirm('删除语音模型', message))) return;

    recorder.cancel();
    await removeModel(entry);
    if (entryFor(config.lang)?.file === entry.file) await saveConfig({ ...config, lang: '' });
    ctx.ui.notify(`${entry.name} 模型已删除`, 'info');
  }

  async function showStatus(ctx: ExtensionContext): Promise<void> {
    const config = await loadConfig();
    const entry = entryFor(config.lang);
    const present = entry ? await installed(entry) : false;
    const lines = [
      `语言：${entry ? `${entry.name}（${entry.code}）` : '未选择'}`,
      `模型：${entry ? (present ? '已安装' : '未安装') : '—'}`,
      `模式：${modeLabels[config.mode]}`,
      `录音：${recorder.active ? '进行中' : recorder.loaded ? '待命（模型已加载）' : '未加载'}`,
      ...(lastSummary ? [lastSummary] : []),
      `快捷键：ctrl+alt+v`,
      `目录：${baseDir()}`,
    ];
    ctx.ui.notify(lines.join('\n'), 'info');
  }

  async function openMenu(ctx: ExtensionContext): Promise<void> {
    while (!shutdown) {
      const config = await loadConfig();
      const entry = entryFor(config.lang);
      const options = [
        '状态',
        entry ? `语言：${entry.name}（切换 / 下载）` : '语言：未选择（下载模型）',
        `模式：${modeLabels[config.mode]}`,
        '删除已安装模型',
        '关闭',
      ];
      const pick = await ctx.ui.select('语音输入 /asr', options);
      if (pick === undefined) return;
      switch (options.indexOf(pick)) {
        case 0:
          return showStatus(ctx);
        case 1:
          await chooseLanguage(ctx, config);
          break;
        case 2:
          await chooseMode(ctx, config);
          break;
        case 3:
          await removeLanguage(ctx);
          break;
        default:
          return;
      }
    }
  }

  async function handle(ctx: ExtensionContext, action: () => Promise<void>) {
    if (ctx.mode !== 'tui' || busy || shutdown) return;
    busy = true;
    try {
      await action();
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
    }
  }

  pi.registerCommand('asr', {
    description: '本地语音输入 · 语言、模型与模式设置',
    handler: async (args, ctx) => handle(ctx, async () => {
      const cmd = args.trim();
      if (cmd === 'toggle') return toggle(ctx);
      if (cmd === 'status') return showStatus(ctx);
      if (cmd) return ctx.ui.notify('用法：/asr [status|toggle]', 'warning');
      if (recorder.active) return ctx.ui.notify('请先结束录音或按 Esc 取消', 'warning');
      await openMenu(ctx);
    }),
  });
  pi.registerShortcut('ctrl+alt+v', {
    description: '开始 / 结束语音输入',
    handler: ctx => handle(ctx, () => toggle(ctx)),
  });
  pi.on('session_start', () => { shutdown = false; });
  pi.on('session_shutdown', () => {
    shutdown = true;
    lastSummary = undefined;
    download?.abort();
    recorder.cancel();
  });
}
