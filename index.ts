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

const commandName = 'tinyasr';
const modeLabels: Record<Mode, string> = {
  eco: 'Low memory · unload after transcription',
  balanced: 'Balanced · unload after 60 s idle',
  performance: 'Performance · keep model loaded',
};
const stopHint = 'Ctrl+Alt+V stop · Esc cancel';
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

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
      const prefix = 'Preview: ';
      const space = width - visibleWidth(prefix);
      if (!draft || space <= 0) return lines;
      const columns = visibleWidth(draft);
      const tail = columns <= space ? draft : '…' + sliceByColumn(draft, columns - space + 1, space - 1, true);
      return [...lines, prefix + tail];
    },
  }));
}

export default function register(pi: ExtensionAPI, recorder = new Recorder(), readConfig = loadConfig): void {
  let busy = false;
  let shutdown = false;
  let pendingStart: AbortController | undefined;
  let download: AbortController | undefined;
  let lastSummary: string | undefined;

  async function toggle(ctx: ExtensionContext) {
    if (ctx.mode !== 'tui' || shutdown) return;
    // Stop and cancel must work even when a menu or a status read is busy.
    if (pendingStart) return pendingStart.abort();
    if (recorder.active) return recorder.stop();
    return handle(ctx, () => prepareRecording(ctx));
  }

  async function prepareRecording(ctx: ExtensionContext) {
    if (!recorder.supported) {
      return ctx.ui.notify('Voice input supports macOS arm64, Windows x64, and Linux x64 only.', 'warning');
    }
    const start = new AbortController();
    pendingStart = start;
    const unsubscribe = onEscape(ctx, () => {
      if (pendingStart === start) start.abort();
      else recorder.cancel();
    });
    const clearRecording = () => {
      unsubscribe();
      ctx.ui.setWidget('tinyasr', undefined);
    };
    start.signal.addEventListener('abort', clearRecording, { once: true });
    try {
      showRecording(ctx, 'Starting voice input… · Esc cancel');
      const config = await readConfig();
      if (start.signal.aborted) return;
      const entry = entryFor(config.lang);
      const present = entry && await installed(entry);
      if (start.signal.aborted) return;
      if (!entry || !present) {
        ctx.ui.notify(`Use /${commandName} to choose a recognition language and download its model first.`, 'warning');
        return;
      }
      startRecording(ctx, config, entry, clearRecording);
      start.signal.removeEventListener('abort', clearRecording);
    } catch (err) {
      if (!start.signal.aborted) throw err;
    } finally {
      pendingStart = undefined;
      start.abort();
    }
  }

  function startRecording(ctx: ExtensionContext, config: Config, entry: Entry, clearRecording: () => void) {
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
          showRecording(ctx, `● Recording · ${entry.name} · ${stopHint}`);
        } else if (phase === 'transcribing') {
          elapsedMs = performance.now() - started;
          showRecording(ctx, 'Transcribing…');
        } else {
          showRecording(ctx, 'Starting voice input…');
        }
      },
      onMeter({ ms, peak, sentAt, preview }) {
        if (preview !== undefined) draft = replaceControlCharacters(stripTerminalSequences(preview)).trim();
        const bars = Math.max(0, Math.min(8, Math.ceil(8 + 3 * Math.log10(peak || 1e-6))));
        const level = '▰'.repeat(bars) + '▱'.repeat(8 - bars);
        // Recognition happens after the native capture snapshot.
        const hint = sentAt - started - ms > 1800 ? 'Audio capture is lagging. Check your microphone.' : stopHint;
        showRecording(ctx, `● Recording ${seconds(ms)}  ${level}  ${hint}`, draft);
      },
      onEnd: clearRecording,
      onError: message => ctx.ui.notify(message, 'error'),
      onResult({ text, audioMs, wordEndMs, gain }) {
        const finalText = text.trim();
        if (audioMs !== undefined && wordEndMs !== undefined) {
          lastSummary = `Last recording: elapsed ${seconds(elapsedMs)} · captured ${seconds(audioMs)} · last word at ${seconds(wordEndMs)} · ${finalText.length} characters`;
          if (gain !== undefined) lastSummary += ` · gain ${gain.toFixed(1)}×`;
          if (elapsedMs - audioMs > 1800) ctx.ui.notify(`Audio capture was shorter than expected. ${lastSummary}`, 'warning');
          else if (audioMs - wordEndMs > 3500) ctx.ui.notify(`No words were recognized near the end. ${lastSummary}`, 'info');
        }
        if (finalText) ctx.ui.pasteToEditor(finalText);
        else ctx.ui.notify('No speech recognized.', 'info');
      },
    });
  }

  async function activateLanguage(ctx: ExtensionContext, config: Config, entry: Entry): Promise<void> {
    if (config.lang === entry.code) {
      ctx.ui.notify(`${entry.name} is already selected.`, 'info');
      return;
    }
    recorder.cancel();
    await saveConfig({ ...config, lang: entry.code });
    ctx.ui.notify(`Recognition language set to ${entry.name}.`, 'info');
  }

  async function chooseLanguage(ctx: ExtensionContext, config: Config): Promise<void> {
    const packs = await installedPacks();
    const options = catalog.map(entry => {
      const model = packs.has(entry.file) ? 'Installed' : `${(entry.size / 1e6).toFixed(1)} MB`;
      const current = config.lang === entry.code ? ' · Current' : '';
      return `${entry.name} (${entry.code}) · ${model}${current}`;
    });
    options.push('Back');

    const pick = await ctx.ui.select('Recognition language', options);
    if (pick === undefined || pick === 'Back') return;
    const entry = catalog[options.indexOf(pick)];
    if (!entry) return;

    if (await installed(entry)) {
      await activateLanguage(ctx, config, entry);
      return;
    }

    const megabytes = (entry.size / 1e6).toFixed(1);
    const confirmed = await ctx.ui.confirm(
      `Download ${entry.name} model`,
      `Save a ${megabytes} MB download to ${installedPath(entry)}?`,
    );
    if (!confirmed) return;

    const controller = new AbortController();
    download = controller;
    const unsubscribe = onEscape(ctx, () => controller.abort());
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      const progress = (percent: number) => ctx.ui.setStatus('asr', `Downloading ${entry.name}: ${percent}% · Esc cancel`);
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
    const pick = await ctx.ui.select('Recognition mode', options);
    if (pick === undefined) return;
    const mode = MODES[options.indexOf(pick)];
    if (!mode) return;
    recorder.cancel();
    await saveConfig({ ...config, mode });
    ctx.ui.notify(`Mode: ${modeLabels[mode]}`, 'info');
  }

  async function removeLanguage(ctx: ExtensionContext): Promise<void> {
    const config = await readConfig();
    const packs = await installedPacks();
    const local = catalog.filter(entry => packs.has(entry.file));
    if (!local.length) {
      ctx.ui.notify('No models installed.', 'info');
      return;
    }
    const options = [...local.map(entry => `${entry.name} (${entry.code})`), 'Back'];
    const pick = await ctx.ui.select('Delete installed model', options);
    if (pick === undefined || pick === 'Back') return;
    const entry = local[options.indexOf(pick)];
    if (!entry) return;

    const shared = sharers(entry);
    const message = shared.length > 0
      ? `Delete ${entry.file}? This also removes the model for ${shared.map(item => item.name).join(', ')}.`
      : `Delete the local ${entry.name} model (${entry.file})?`;
    if (!(await ctx.ui.confirm('Delete speech model', message))) return;

    recorder.cancel();
    await removeModel(entry);
    if (entryFor(config.lang)?.file === entry.file) await saveConfig({ ...config, lang: '' });
    ctx.ui.notify(`Deleted ${entry.file}.`, 'info');
  }

  async function showStatus(ctx: ExtensionContext): Promise<void> {
    const config = await readConfig();
    const entry = entryFor(config.lang);
    const present = entry ? await installed(entry) : false;
    const lines = [
      `Recognition language: ${entry ? `${entry.name} (${entry.code})` : 'Not selected'}`,
      `Model: ${entry ? (present ? 'Installed' : 'Not installed') : '—'}`,
      `Mode: ${modeLabels[config.mode]}`,
      `Recorder: ${recorder.active ? 'Active' : recorder.loaded ? 'Idle (model loaded)' : 'Not loaded'}`,
      ...(lastSummary ? [lastSummary] : []),
      `Shortcut: Ctrl+Alt+V`,
      `Data directory: ${baseDir()}`,
    ];
    ctx.ui.notify(lines.join('\n'), 'info');
  }

  async function openMenu(ctx: ExtensionContext): Promise<void> {
    while (!shutdown) {
      const config = await readConfig();
      const entry = entryFor(config.lang);
      const options = [
        'Status',
        `Recognition language: ${entry ? entry.name : 'Not selected'}`,
        `Mode: ${modeLabels[config.mode]}`,
        'Delete installed model',
        'Close',
      ];
      const pick = await ctx.ui.select(`Voice input (/${commandName})`, options);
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

  pi.registerCommand(commandName, {
    description: 'Offline voice input: language, model, and mode settings',
    handler: async (args, ctx) => {
      const cmd = args.trim();
      if (cmd === 'toggle') return toggle(ctx);
      return handle(ctx, async () => {
        if (cmd === 'status') return showStatus(ctx);
        if (cmd) return ctx.ui.notify(`Usage: /${commandName} [status|toggle]`, 'warning');
        if (recorder.active) return ctx.ui.notify('Stop voice input or press Esc to cancel first.', 'warning');
        await openMenu(ctx);
      });
    },
  });
  pi.registerShortcut('ctrl+alt+v', {
    description: 'Start or stop voice input',
    handler: toggle,
  });
  pi.on('session_start', () => { shutdown = false; });
  pi.on('session_shutdown', () => {
    shutdown = true;
    lastSummary = undefined;
    pendingStart?.abort();
    download?.abort();
    recorder.cancel();
  });
}
