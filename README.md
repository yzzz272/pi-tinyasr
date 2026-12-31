# pi-tinyasr

<kbd><a href="README.zh-CN.md">简体中文</a></kbd>

Offline voice input for [Pi](https://pi.dev/). See a live preview as you speak. When you stop, only the final transcript goes into your draft. Nothing is sent automatically.

## Install

```sh
pi install git:github.com/yzzz272/pi-tinyasr@dist
```

Requires Git and Node.js 22.19+. Prebuilt runners are available for **macOS arm64, Windows x64, and Linux x64**. Linux requires glibc 2.35+ and the ALSA runtime library.

Mac microphone input has been tested on Apple Silicon. Windows and Linux builds pass CI, but have not yet been tested with a physical microphone.

For a smaller download, pick your platform's archive from [Releases](https://github.com/yzzz272/pi-tinyasr/releases), extract it, and run `pi install <absolute-path-to-extracted-folder>`.

To update a Git install, run `pi update git:github.com/yzzz272/pi-tinyasr@dist`, then `/reload` in Pi.

## Usage

Starting with `v0.1.1`, use `/tinyasr`. The interface is in English and the language picker uses native names such as English, 简体中文, and 繁體中文. Version `v0.1.0` used `/asr`.

1. Open `/tinyasr`, choose **Recognition language**, and download its model.
2. Press `Ctrl+Alt+V` to start. Speak when **Recording** appears.
3. To stop, press `Ctrl+Alt+V` again or `Enter` (available in the current source). The final transcript goes into your draft without being sent.
4. Press `Esc` to cancel without changing your draft.

**Search languages…** filters by native name, English name, or code. Installed languages appear first. Recording shows the time remaining until the 119-second auto-stop. The countdown turns red for the last 15 seconds.

If your terminal does not pass through the shortcut, use `/tinyasr toggle`. Run `/tinyasr status` to see where models are stored and review the last recording. Use `/tinyasr doctor` to check the runner or recover a damaged configuration or model.

## Models and privacy

[Language models](catalog.ts) are downloaded from Hugging Face and verified on demand. Simplified and Traditional Mandarin share a single model of about 37 MB.

Once the model is downloaded, recognition runs offline. The plugin does not save recordings or upload audio or transcripts.

## Development

See the [developer guide (Chinese)](https://github.com/yzzz272/pi-tinyasr/blob/main/docs/development.md) for source builds, troubleshooting, and distribution.

Upstream: [TinyASR and its models (Apache-2.0)](licenses/TinyASR-Apache-2.0.txt), [Silero VAD (MIT)](licenses/Silero-VAD-MIT.txt).
