import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Mode } from './store.ts';

const runnerPath = fileURLToPath(new URL('./bin/pi-tinyasr-runner', import.meta.url));
type Phase = 'loading' | 'recording' | 'transcribing';
type Request = {
  modelPath: string;
  lang: string;
  mode: Mode;
  onPhase(phase: Phase): void;
  onResult(text: string): void;
  onError(message: string): void;
  onEnd(): void;
};

// A session can keep a warm process, but never an open mic, between requests.
export class Recorder {
  private child?: ChildProcessWithoutNullStreams;
  private request?: Request;
  private phase?: Phase;
  private timer?: NodeJS.Timeout;
  private lang?: string;
  private executable: string;

  constructor(executable = runnerPath) {
    this.executable = executable;
  }

  get active() { return !!this.request; }
  get loaded() { return !!this.child; }

  private schedule(ms: number, action: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(action, ms).unref();
  }

  private send(cmd: 'start' | 'stop') {
    this.child?.stdin.write(`${JSON.stringify({ cmd })}\n`);
  }

  start(request: Request) {
    if (this.active) return;
    if (this.lang !== request.lang) this.cancel();
    this.request = request;
    this.phase = 'loading';
    request.onPhase(this.phase);
    this.schedule(30_000, () => this.fail('模型或麦克风启动超时'));
    if (this.child) {
      this.send('start');
      return;
    }

    this.lang = request.lang;
    const child = spawn(this.executable, [request.modelPath, request.lang]);
    this.child = child;
    child.stderr.resume();
    // Stale callbacks from a cancelled process must never affect a new request.
    const fail = (err: Error) => {
      if (this.child === child) this.fail(`语音运行器不可用：${err.message}`);
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.on('close', (code, signal) => {
      if (this.child === child) this.fail(`语音运行器退出：${signal ?? code}`);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('error', fail);
    lines.on('line', line => {
      if (this.child !== child || !this.request) return;
      let event;
      try { event = JSON.parse(line); }
      catch { return this.fail('运行器返回了无效数据'); }
      if (event?.event === 'error') {
        this.fail(String(event.message || '语音识别失败'));
      } else if (event?.event === 'ready' && this.phase === 'loading') {
        this.send('start');
      } else if (event?.event === 'recording' && this.phase === 'loading') {
        this.phase = 'recording';
        this.schedule(119_000, () => this.stop());
        this.request.onPhase(this.phase);
      } else if (event?.event === 'result' && this.phase === 'transcribing' && typeof event.text === 'string') {
        const done = this.request;
        this.finish();
        if (done.mode === 'eco') this.cancel();
        if (done.mode === 'balanced') this.schedule(60_000, () => this.cancel());
        done.onResult(event.text);
      } else {
        this.fail('运行器状态异常');
      }
    });
  }

  stop() {
    if (this.phase === 'loading') return this.cancel();
    if (this.phase !== 'recording') return;
    this.phase = 'transcribing';
    this.request?.onPhase(this.phase);
    this.schedule(60_000, () => this.fail('识别超时'));
    this.send('stop');
  }

  private finish() {
    clearTimeout(this.timer);
    const done = this.request;
    this.request = undefined;
    this.phase = undefined;
    done?.onEnd();
  }

  private fail(message: string) {
    const failed = this.request;
    this.cancel();
    failed?.onError(message);
  }

  cancel() {
    const child = this.child;
    this.child = undefined;
    this.lang = undefined;
    child?.kill('SIGKILL');
    this.finish();
  }
}
