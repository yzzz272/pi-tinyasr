import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { catalog, filterLanguages } from './catalog.ts';
import {
  backupAndResetConfig,
  baseDir,
  checkModel,
  downloadModel,
  entryFor,
  installed,
  installedPacks,
  installedPath,
  InvalidConfigError,
  loadConfig,
  MODES,
  recoveryArtifacts,
  removeModel,
  selectModel,
  sharers,
  updateConfig,
  type Config,
  type Entry,
  type Mode,
} from './store.ts';
import { Recorder } from './recorder.ts';
import {
  isKeyRelease,
  isKeyRepeat,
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
const stopHint = 'Enter/Ctrl+Alt+V stop · Esc cancel';
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function onVoiceKeys(ctx: ExtensionContext, cancel: () => void, stop?: () => void) {
  return ctx.ui.onTerminalInput(data => {
    if (matchesKey(data, 'escape')) {
      if (!isKeyRelease(data)) cancel();
    } else if (stop && matchesKey(data, 'enter')) {
      if (!isKeyRelease(data) && !isKeyRepeat(data)) stop();
    } else {
      return;
    }
    return { consume: true };
  });
}

function showRecording(ctx: ExtensionContext, status: string | ((theme: Theme) => string), draft = '') {
  ctx.ui.setWidget('tinyasr', (_tui, theme) => ({
    invalidate() {},
    render(width) {
      const text = typeof status === 'string' ? status : status(theme);
      const lines = [truncateToWidth(text, width, '…')];
      const prefix = 'Preview: ';
      const space = width - visibleWidth(prefix);
      if (!draft || space <= 0) return lines;
      const columns = visibleWidth(draft);
      const tail = columns <= space ? draft : `…${sliceByColumn(draft, columns - space + 1, space - 1, true)}`;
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
    const unsubscribe = onVoiceKeys(ctx, () => {
      if (pendingStart === start) start.abort();
      else recorder.cancel();
    }, () => {
      // Consume Enter until this attempt ends, even while loading or transcribing.
      if (recorder.recording) recorder.stop();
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
    let details = `${entry.name} · ${stopHint}`;
    let secondsLeft: number | undefined;
    const updateRecording = () => {
      const remaining = secondsLeft;
      const status = details;
      showRecording(ctx, theme => {
        if (remaining === undefined) return `● Recording · ${status}`;
        const label = `${remaining}s left`;
        const countdown = remaining <= 15 ? theme.fg('error', label) : label;
        return `● Recording · ${countdown} · ${status}`;
      }, draft);
    };
    recorder.start({
      modelPath: installedPath(entry),
      lang: entry.code,
      mode: config.mode,
      onPhase(phase) {
        if (phase === 'recording') {
          started = performance.now();
          updateRecording();
        } else if (phase === 'stopping') {
          elapsedMs = performance.now() - started;
          showRecording(ctx, 'Stopping…');
        } else if (phase === 'transcribing') {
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
        details = `${seconds(ms)}  ${level}  ${hint}`;
        updateRecording();
      },
      onCountdown(remaining) {
        secondsLeft = remaining;
        updateRecording();
      },
      onEnd: clearRecording,
      onError: message => ctx.ui.notify(`${message}\nRun /${commandName} doctor to check the runner and model.`, 'error'),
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

  async function activateLanguage(ctx: ExtensionContext, entry: Entry, signal?: AbortSignal): Promise<void> {
    if (!await selectModel(entry, signal)) {
      ctx.ui.notify(`${entry.name} is already selected.`, 'info');
      return;
    }
    recorder.cancel();
    ctx.ui.notify(`Recognition language set to ${entry.name}.`, 'info');
  }

  async function chooseLanguage(ctx: ExtensionContext, config: Config): Promise<void> {
    const packs = await installedPacks();
    const order = (entry: Entry) => packs.has(entry.file) ? Number(entry.code !== config.lang) : 2;
    const entries = [...catalog].sort((a, b) => order(a) - order(b));
    const search = 'Search languages…';
    const showAll = 'Show all languages';
    let query = '';
    while (!shutdown) {
      const visible = filterLanguages(entries, query);
      const options = visible.map(entry => {
        const model = packs.has(entry.file) ? 'Installed' : `${(entry.size / 1e6).toFixed(1)} MB`;
        const current = config.lang === entry.code ? ' · Current' : '';
        return `${entry.name} (${entry.code}) · ${model}${current}`;
      });
      const resultTitle = visible.length ? 'Matching recognition languages' : 'No matching recognition languages';
      const pick = await ctx.ui.select(query ? resultTitle : 'Recognition language', [
        search, ...(query ? [showAll] : []), ...options, 'Back',
      ]);
      if (pick === undefined || pick === 'Back' || shutdown) return;
      if (pick === search) {
        const value = await ctx.ui.input('Search recognition languages', 'Native name, English name, or code');
        if (value !== undefined) query = value.trim();
        continue;
      }
      if (pick === showAll) {
        query = '';
        continue;
      }
      const entry = visible[options.indexOf(pick)];
      if (!entry) return;

      if (await installed(entry)) return activateLanguage(ctx, entry);
      return fetchLanguage(ctx, entry);
    }
  }

  async function fetchLanguage(ctx: ExtensionContext, entry: Entry, repair = false): Promise<void> {
    const megabytes = (entry.size / 1e6).toFixed(1);
    const confirmed = await ctx.ui.confirm(
      `${repair ? 'Repair' : 'Download'} ${entry.name} model`,
      repair
        ? `Download ${megabytes} MB and replace ${entry.file} only after verification?`
        : `Save a ${megabytes} MB download to ${installedPath(entry)}?`,
    );
    if (!confirmed || shutdown) return;
    if (repair) recorder.cancel();

    const controller = new AbortController();
    download = controller;
    const unsubscribe = onVoiceKeys(ctx, () => controller.abort());
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      const progress = (percent: number) => ctx.ui.setStatus('asr', `Downloading ${entry.name}: ${percent}% · Esc cancel`);
      progress(0);
      await downloadModel(entry, progress, signal);
      if (!signal.aborted) {
        if (repair) ctx.ui.notify(`${entry.name} model repaired.`, 'info');
        else await activateLanguage(ctx, entry, signal);
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      unsubscribe();
      download = undefined;
      ctx.ui.setStatus('asr', undefined);
    }
  }

  async function chooseMode(ctx: ExtensionContext): Promise<void> {
    const options = MODES.map(mode => modeLabels[mode]);
    const pick = await ctx.ui.select('Recognition mode', options);
    if (pick === undefined) return;
    const mode = MODES[options.indexOf(pick)];
    if (!mode) return;
    await updateConfig({ mode });
    recorder.cancel();
    ctx.ui.notify(`Mode: ${modeLabels[mode]}`, 'info');
  }

  async function removeLanguage(ctx: ExtensionContext): Promise<void> {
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
    ctx.ui.notify(`Deleted ${entry.file}.`, 'info');
  }

  async function showStatus(ctx: ExtensionContext): Promise<void> {
    const config = await readConfig();
    const entry = entryFor(config.lang);
    const present = entry ? await installed(entry) : false;
    const modelState = present ? 'Installed' : 'Not installed';
    const idleState = recorder.loaded ? 'Idle (model loaded)' : 'Not loaded';
    const lines = [
      `Recognition language: ${entry ? `${entry.name} (${entry.code})` : 'Not selected'}`,
      `Model: ${entry ? modelState : '—'}`,
      `Mode: ${modeLabels[config.mode]}`,
      `Recorder: ${recorder.active ? 'Active' : idleState}`,
      ...(lastSummary ? [lastSummary] : []),
      'Shortcuts: Ctrl+Alt+V (start/stop), Enter (stop), Esc (cancel)',
      `Data directory: ${baseDir()}`,
    ];
    ctx.ui.notify(lines.join('\n'), 'info');
  }

  async function doctor(ctx: ExtensionContext): Promise<void> {
    if (recorder.active) return ctx.ui.notify('Stop voice input or press Esc to cancel first.', 'warning');
    const artifacts = await recoveryArtifacts();
    if (artifacts.length) {
      ctx.ui.notify(`Lock or temporary files found (possibly in use by another Pi):\n${artifacts.join('\n')}\nNothing was removed.`, 'warning');
    }
    let config: Config;
    try {
      config = await readConfig();
    } catch (err) {
      if (!(err instanceof InvalidConfigError)) throw err;
      const reset = await ctx.ui.confirm(
        'Reset invalid TinyASR configuration?',
        'Keep a backup and reset TinyASR settings? Downloaded models will be kept.',
      );
      if (!reset || shutdown) return;
      const backup = await backupAndResetConfig();
      if (backup) recorder.cancel();
      ctx.ui.notify(backup ? `Settings reset. Backup: ${backup}` : 'Settings are already readable.', 'info');
      return;
    }

    const executable = recorder.executable;
    if (executable) {
      try {
        if (!(await stat(executable)).isFile()) throw new Error('Not a regular file.');
        await access(executable, constants.X_OK);
        ctx.ui.notify('Runner file is accessible.', 'info');
      } catch {
        ctx.ui.notify(`Runner file is missing or cannot be executed: ${executable}`, 'warning');
      }
    } else {
      ctx.ui.notify('This platform has no bundled runner.', 'warning');
    }
    const entry = entryFor(config.lang);
    if (!entry) return ctx.ui.notify('No recognition language selected.', 'info');
    const status = await checkModel(entry);
    if (status === 'valid') return ctx.ui.notify(`${entry.name} model passed SHA-256 verification.`, 'info');
    ctx.ui.notify(status === 'missing' ? `${entry.name} model is missing.` : `${entry.name} model failed verification.`, 'warning');
    await fetchLanguage(ctx, entry, true);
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
        'Diagnostics and repair',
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
          await chooseMode(ctx);
          break;
        case 3:
          await removeLanguage(ctx);
          break;
        case 4:
          return doctor(ctx);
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
      if (err instanceof InvalidConfigError) {
        ctx.ui.notify(`Invalid TinyASR configuration. Run /${commandName} doctor to recover it.`, 'error');
      } else {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
      }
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
        if (cmd === 'doctor') return doctor(ctx);
        if (cmd) return ctx.ui.notify(`Usage: /${commandName} [status|toggle|doctor]`, 'warning');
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
