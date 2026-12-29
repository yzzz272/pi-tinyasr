#!/bin/sh
# Silent, offline smoke test: synthesize a fixed sentence into a temporary file.
set -eu
model=${1:?Usage: sh scripts/smoke.sh /path/to/zh.tzf.gz}
runner="$(dirname "$0")/../bin/pi-tinyasr-runner"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
say -v Tingting -o "$work/test.aiff" '你好，这是一次语音识别测试。今天天气很好，我们一起去公园散步。'
afconvert -f WAVE -d LEI16@16000 -c 1 "$work/test.aiff" "$work/test.wav"
python3 - "$work" <<'PY'
import pathlib, sys, wave
root = pathlib.Path(sys.argv[1])
with wave.open(str(root / 'test.wav')) as audio:
    assert audio.getparams()[:3] == (1, 2, 16000)
    (root / 'test.pcm').write_bytes(audio.readframes(audio.getnframes()))
PY
/usr/bin/time -l "$runner" "$model" zh-Hans --pcm "$work/test.pcm" > "$work/result.jsonl"
node - "$work/result.jsonl" <<'JS'
const events = require('node:fs').readFileSync(process.argv[2], 'utf8').trim().split('\n').map(line => JSON.parse(line));
const text = events.find(event => event.event === 'result')?.text;
console.log(text);
if (!text?.includes('公园')) process.exit(1);
JS
