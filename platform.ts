// Keep the original macOS path so existing local installs continue to work.
export const runnerFiles: Readonly<Record<string, string | undefined>> = {
  'darwin-arm64': 'bin/pi-tinyasr-runner',
  'linux-x64': 'bin/pi-tinyasr-runner-linux-x64',
  'win32-x64': 'bin/pi-tinyasr-runner-win32-x64.exe',
};

export function runnerFile(platform: string = process.platform, arch: string = process.arch) {
  return runnerFiles[`${platform}-${arch}`];
}
