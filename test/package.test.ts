import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { catalog } from "../catalog.ts";

test("Pi can load the packaged entry without a model or microphone", async t => {
  const dir = await mkdtemp(join(tmpdir(), "asr-loader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = process.env.TINYASR_TEST_PACKAGE ?? resolve(import.meta.dirname, "..");
  const result = await discoverAndLoadExtensions([root], dir, dir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions.find(item => item.commands.has("asr"));
  assert.ok(ext);
  assert.equal(ext.shortcuts.size, 1);
  assert.ok(ext.handlers.has("session_shutdown"));
});

test("the catalog has unique codes, pinned downloads and consistent shared packs", () => {
  const byCode = new Map(catalog.map(model => [model.code, model.file]));
  assert.equal(byCode.size, catalog.length);
  assert.equal(byCode.get("zh-Hans"), "zh.tzf.gz");
  assert.equal(byCode.get("zh-Hant"), byCode.get("zh-Hans"));
  assert.equal(byCode.get("yue"), "yue.tzf.gz");
  const packs = new Map<string, string>();
  for (const { file, size, sha256, url } of catalog) {
    assert.match(file, /^[a-z-]+\.tzf\.gz$/);
    assert.match(sha256, /^[a-f0-9]{64}$/);
    assert.match(url, /^https:\/\/huggingface\.co\/TelegramMessenger\/TinyASR\/resolve\/[a-f0-9]{40}\/models\//);
    assert.ok(url.endsWith(`/${file}`) && size > 0);
    const identity = `${size}:${sha256}:${url}`;
    if (packs.has(file)) assert.equal(identity, packs.get(file));
    packs.set(file, identity);
  }
});
