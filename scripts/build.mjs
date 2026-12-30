import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runnerFile } from '../platform.ts';

const revision = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
const vendor = 'runner/vendor/tinyasr';
const destination = runnerFile();
if (!destination) throw new Error(`Unsupported build target: ${process.platform}/${process.arch}`);

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const run = (command, args, options) => execFileSync(command, args, { stdio: 'inherit', ...options });

const vadPath = 'runner/assets/silero_vad.onnx.gz';
const expectedVadHash = '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13';
if (createHash('sha256').update(readFileSync(vadPath)).digest('hex') !== expectedVadHash) {
  throw new Error(`SHA-256 mismatch: ${vadPath}`);
}

const stamp = join(vendor, 'revision');
if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== revision) {
  // Fetch only the pinned library sources; the upstream repository also contains model weights.
  mkdirSync(dirname(vendor), { recursive: true });
  const temp = mkdtempSync(join(dirname(vendor), 'build.'));
  try {
    const git = (args, options) => run('git', ['-C', temp, ...args], options);
    const sources = ['Cargo.toml', 'LICENSE', 'src'];
    git(['init', '-q']);
    git(['remote', 'add', 'origin', 'https://github.com/dkaraush/tinyasr.git']);
    git(['fetch', '--filter=blob:none', '--depth=1', 'origin', revision]);
    // Fetch the selected blobs in one request instead of relying on checkout's lazy fetch.
    const blobs = git(['ls-tree', '-r', '--object-only', revision, '--', ...sources], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    git(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '--no-tags', '--no-write-fetch-head',
      '--filter=blob:none', '--stdin', 'origin'], { input: blobs, stdio: ['pipe', 'inherit', 'inherit'] });
    git(['checkout', '-q', revision, '--', ...sources]);
    rmSync(join(temp, '.git'), { recursive: true });
    writeFileSync(join(temp, 'revision'), revision + '\n');
    rmSync(vendor, { recursive: true, force: true });
    renameSync(temp, vendor);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

run('cargo', ['build', '--release', '--locked', '--manifest-path', 'runner/Cargo.toml', '--target-dir', 'runner/target']);
const built = process.platform === 'win32' ? 'pi-tinyasr-runner.exe' : 'pi-tinyasr-runner';
const outputDir = dirname(destination);
mkdirSync(outputDir, { recursive: true });
// Replace the file atomically; rewriting an existing signed Mach-O inode can invalidate it.
const stage = mkdtempSync(join(outputDir, '.build.'));
try {
  const pending = join(stage, built);
  copyFileSync(join('runner/target/release', built), pending);
  chmodSync(pending, 0o755);
  renameSync(pending, destination);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
