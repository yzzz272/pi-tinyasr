import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runnerFile } from './platform.ts';
import type { Mode } from './store.ts';

const binary = runnerFile();
const bundledRunner = binary ? { executable: fileURLToPath(new URL(binary, import.meta.url)) } : undefined;
type RunnerCommand = { executable: string; args?: readonly string[] };
type Phase = 'loading' | 'recording' | 'stopping' | 'transcribing';
type Meter = { ms: number; peak: number };
type Poll = { sentAt: number; preview?: string };
type Result = { text: string; audioMs?: number; wordEndMs?: number; gain?: number };

const MAX_AUDIO_MS = 120_000;
const RECORDING_LIMIT_MS = 119_000;
function boundedNumber(value: unknown, min = 0, max = Infinity): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

type Request = {
  modelPath: string;
  lang: string;
  mode: Mode;
  onPhase(phase: Phase): void;
  onMeter(meter: Meter & Poll): void;
  onCountdown?(secondsLeft: number): void;
  onResult(result: Result): void;
  onError(message: string): void;
  onEnd(): void;
};

type Job = { request: Request; phase: Phase; poll?: Poll; secondsLeft?: number };

// Older bundled runners emit these diagnostics in Chinese.
function runnerError(message?: string): string {
  switch (message) {
    case '未找到麦克风': return 'No microphone found.';
    case '不支持的麦克风采样配置': return 'Unsupported microphone sample configuration.';
    case '未采集到声音，请检查麦克风权限': return 'No audio captured. Check microphone permissions.';
  }
  const formatPrefix = '不支持的麦克风格式: ';
  if (message?.startsWith(formatPrefix)) {
    return `Unsupported microphone sample format: ${message.slice(formatPrefix.length)}`;
  }
  return message || 'Speech recognition failed.';
}

// Reusing a model process does not keep its microphone open.
export class Recorder {
  private child?: ChildProcessWithoutNullStreams;
  private lang?: string;
  private job?: Job;
  private deadline?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private readonly command?: RunnerCommand;

  constructor(command: RunnerCommand | undefined = bundledRunner) {
    this.command = command;
  }

  get supported() { return !!this.command; }
  get executable() { return this.command?.executable; }
  get active() { return !!this.job; }
  get recording() { return this.job?.phase === 'recording'; }
  get loaded() { return !!this.child; }

  start(request: Request) {
    if (this.job || !this.command) return;
    if (this.lang !== request.lang) this.cancel();
    const job: Job = { request, phase: 'loading' };
    this.job = job;
    this.enter(job, 'loading', 30_000, () => this.fail('Timed out while loading the model or starting the microphone.'));
    if (this.job !== job) return;
    if (this.child) this.send('start');
    else this.launch(this.command, request);
  }

  stop() {
    const job = this.job;
    if (job?.phase === 'loading') return this.cancel();
    if (job?.phase !== 'recording') return;
    clearInterval(this.pollTimer);
    this.enter(job, 'stopping', 60_000, () => this.fail('Timed out while stopping or transcribing.'));
    this.send('stop');
  }

  cancel() {
    const child = this.child;
    this.child = undefined;
    this.lang = undefined;
    child?.kill('SIGKILL');
    this.finish();
  }

  private launch({ executable, args = [] }: RunnerCommand, { modelPath, lang }: Request) {
    const child = spawn(executable, [...args, modelPath, lang], { windowsHide: true });
    this.child = child;
    this.lang = lang;
    child.stderr.resume();
    const fail = (err: Error) => {
      if (this.child === child) this.fail(`Could not run the speech runner: ${err.message}`);
    };
    const lines = createInterface({ input: child.stdout });
    for (const source of [child, child.stdin, child.stdout, lines]) source.on('error', fail);
    child.on('close', (code, signal) => {
      if (this.child === child) this.fail(`Speech runner exited: ${signal ?? code}`);
    });
    lines.on('line', line => {
      if (this.child === child && this.job) this.receive(this.job, line);
    });
  }

  private receive(job: Job, line: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch { return this.fail('Speech runner returned invalid data.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return this.fail('Speech runner returned invalid data.');
    }
    const event = parsed as Record<string, unknown>;
    const { phase, poll, request } = job;
    switch (event.event) {
      case 'error':
        return this.fail(runnerError(typeof event.message === 'string' ? event.message : undefined));
      case 'ready':
        if (phase === 'loading') return this.send('start');
        break;
      case 'recording': {
        if (phase !== 'loading') break;
        const meter = event.meter === true;
        const endsAt = performance.now() + RECORDING_LIMIT_MS;
        this.enter(job, 'recording', RECORDING_LIMIT_MS, () => this.stop());
        this.tick(job, endsAt, false);
        if (this.job === job && job.phase === 'recording' && (meter || request.onCountdown)) {
          this.pollTimer = setInterval(() => this.tick(job, endsAt, meter), 500).unref();
        }
        return;
      }
      case 'preview':
        if (phase === 'recording' && poll && typeof event.text === 'string') poll.preview = event.text;
        return;
      case 'meter': {
        if (phase !== 'recording' || !poll) return;
        job.poll = undefined;
        const ms = boundedNumber(event.ms, 0, MAX_AUDIO_MS);
        const peak = boundedNumber(event.peak);
        if (ms !== undefined && peak !== undefined) request.onMeter({ ms, peak, ...poll });
        return;
      }
      case 'stopped':
        if (phase !== 'stopping') break;
        this.enter(job, 'transcribing', 60_000, () => this.fail('Transcription timed out.'));
        return;
      case 'result':
        // Older runners send the final result without a capture-closed acknowledgment.
        if ((phase !== 'stopping' && phase !== 'transcribing') || typeof event.text !== 'string') break;
        if (request.mode === 'eco') this.cancel();
        else {
          this.finish();
          if (request.mode === 'balanced') this.schedule(60_000, () => this.cancel());
        }
        // Optional diagnostics are not grounds to discard a valid transcript.
        return request.onResult({
          text: event.text,
          audioMs: boundedNumber(event.audioMs, 0, MAX_AUDIO_MS),
          wordEndMs: boundedNumber(event.wordEndMs, 0, MAX_AUDIO_MS),
          gain: boundedNumber(event.gain, 1, 32),
        });
    }
    this.fail('Unexpected speech runner event.');
  }

  private tick(job: Job, endsAt: number, meter: boolean) {
    if (this.job !== job || job.phase !== 'recording') return;
    const now = performance.now();
    const secondsLeft = Math.ceil((endsAt - now) / 1000);
    // Use the auto-stop clock even when the runner is still processing a meter request.
    if (secondsLeft > 0 && secondsLeft !== job.secondsLeft) {
      job.secondsLeft = secondsLeft;
      job.request.onCountdown?.(secondsLeft);
    }
    // The meter reply acknowledges the poll and delivers any preceding preview.
    if (!meter || job.poll || this.job !== job || job.phase !== 'recording') return;
    job.poll = { sentAt: now };
    this.send('meter');
  }

  private send(cmd: 'start' | 'stop' | 'meter') {
    const request = cmd === 'stop' ? { cmd, ack: true } : { cmd };
    this.child?.stdin.write(`${JSON.stringify(request)}\n`);
  }

  private enter(job: Job, phase: Phase, ms: number, expire: () => void) {
    job.phase = phase;
    this.schedule(ms, expire);
    job.request.onPhase(phase);
  }

  private schedule(ms: number, action: () => void) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(action, ms).unref();
  }

  private finish() {
    clearInterval(this.pollTimer);
    clearTimeout(this.deadline);
    const job = this.job;
    this.job = undefined;
    job?.request.onEnd();
  }

  private fail(message: string) {
    const request = this.job?.request;
    this.cancel();
    request?.onError(message);
  }
}
