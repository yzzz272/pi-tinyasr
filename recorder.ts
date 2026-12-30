import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runnerFile } from './platform.ts';
import type { Mode } from './store.ts';

const binary = runnerFile();
const bundledRunner = binary ? { executable: fileURLToPath(new URL(binary, import.meta.url)) } : undefined;
type RunnerCommand = { executable: string; args?: readonly string[] };
type Phase = 'loading' | 'recording' | 'transcribing';
type Meter = { ms: number; peak: number };
type Poll = { sentAt: number; preview?: string };
type Result = { text: string; audioMs?: number; wordEndMs?: number; gain?: number };
type RunnerEvent =
  | { event: 'ready' }
  | { event: 'error'; message: string }
  | { event: 'recording'; meter?: boolean }
  | ({ event: 'meter' } & Meter)
  | { event: 'preview'; text: string }
  | ({ event: 'result' } & Result);

type Request = {
  modelPath: string;
  lang: string;
  mode: Mode;
  onPhase(phase: Phase): void;
  onMeter(meter: Meter & Poll): void;
  onResult(result: Result): void;
  onError(message: string): void;
  onEnd(): void;
};

type Job = { request: Request; phase: Phase; poll?: Poll };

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
  get active() { return !!this.job; }
  get loaded() { return !!this.child; }

  start(request: Request) {
    if (this.job || !this.command) return;
    if (this.lang !== request.lang) this.cancel();
    const job: Job = { request, phase: 'loading' };
    this.job = job;
    this.enter(job, 'loading', 30_000, () => this.fail('模型或麦克风启动超时'));
    if (this.child) this.send('start');
    else this.launch(this.command, request);
  }

  stop() {
    const job = this.job;
    if (job?.phase === 'loading') return this.cancel();
    if (job?.phase !== 'recording') return;
    clearInterval(this.pollTimer);
    this.enter(job, 'transcribing', 60_000, () => this.fail('识别超时'));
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
      if (this.child === child) this.fail(`语音运行器不可用：${err.message}`);
    };
    const lines = createInterface({ input: child.stdout });
    for (const source of [child, child.stdin, child.stdout, lines]) source.on('error', fail);
    child.on('close', (code, signal) => {
      if (this.child === child) this.fail(`语音运行器退出：${signal ?? code}`);
    });
    lines.on('line', line => {
      if (this.child === child && this.job) this.receive(this.job, line);
    });
  }

  private receive(job: Job, line: string) {
    let event: RunnerEvent;
    try { event = JSON.parse(line); }
    catch { return this.fail('运行器返回了无效数据'); }
    const { phase, poll, request } = job;
    switch (event?.event) {
      case 'error':
        return this.fail(String(event.message || '语音识别失败'));
      case 'ready':
        if (phase === 'loading') return this.send('start');
        break;
      case 'recording':
        if (phase !== 'loading') break;
        this.enter(job, 'recording', 119_000, () => this.stop());
        if (event.meter) this.pollTimer = setInterval(() => this.poll(job), 500).unref();
        return;
      case 'preview':
        if (phase === 'recording' && poll && typeof event.text === 'string') poll.preview = event.text;
        return;
      case 'meter':
        if (phase !== 'recording' || !poll) return;
        job.poll = undefined;
        if (Number.isFinite(event.ms) && Number.isFinite(event.peak)) {
          request.onMeter({ ms: event.ms, peak: event.peak, ...poll });
        }
        return;
      case 'result':
        if (phase !== 'transcribing' || typeof event.text !== 'string') break;
        if (request.mode === 'eco') this.cancel();
        else {
          this.finish();
          if (request.mode === 'balanced') this.schedule(60_000, () => this.cancel());
        }
        return request.onResult(event);
    }
    this.fail('运行器状态异常');
  }

  private poll(job: Job) {
    // The meter reply acknowledges the poll and delivers any preceding preview.
    if (job.poll) return;
    job.poll = { sentAt: performance.now() };
    this.send('meter');
  }

  private send(cmd: 'start' | 'stop' | 'meter') {
    this.child?.stdin.write(`${JSON.stringify({ cmd })}\n`);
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
