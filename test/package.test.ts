import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { catalog, filterLanguages } from "../catalog.ts";
import { runnerFile } from "../platform.ts";

test("Pi can load the packaged entry without a model or microphone", async t => {
  const dir = await mkdtemp(join(tmpdir(), "asr-loader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = process.env.TINYASR_TEST_PACKAGE ?? resolve(import.meta.dirname, "..");
  const result = await discoverAndLoadExtensions([root], dir, dir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions.find(item => item.commands.has("tinyasr"));
  assert.ok(ext);
  assert.deepEqual([...ext.commands.keys()], ["tinyasr"]);
  assert.equal(ext.shortcuts.size, 1);
  assert.ok(ext.handlers.has("session_shutdown"));
});

test("selects only native runners that are shipped", () => {
  assert.equal(runnerFile("darwin", "arm64"), "bin/pi-tinyasr-runner");
  assert.equal(runnerFile("linux", "x64"), "bin/pi-tinyasr-runner-linux-x64");
  assert.equal(runnerFile("win32", "x64"), "bin/pi-tinyasr-runner-win32-x64.exe");
  for (const os of ["darwin", "linux", "win32"]) {
    assert.equal(runnerFile(os, os === "darwin" ? "x64" : "arm64"), undefined);
  }
});

test("recognition languages use native script and distinguish variants", () => {
  const names = new Map(catalog.map(({ code, name }) => [code, name]));
  for (const [code, name] of Object.entries({
    en: "English", "zh-Hans": "简体中文", "zh-Hant": "繁體中文", ja: "日本語",
    "ar-Levantine": "العربية الشامية", "ku-Kurmanji": "Kurmancî", "ku-Sorani": "سۆرانی",
  })) assert.equal(names.get(code), name);
  assert.notEqual(names.get("sr_latn"), names.get("sr"));
  assert.notEqual(names.get("ja-Hira"), names.get("ja-Kana"));
});

test("language search uses native names, English names, and model codes", () => {
  const codes = (query: string) => filterLanguages(catalog, query).map(({ code }) => code);
  for (const query of [" Japanese ", "JA", "日本語"]) assert.deepEqual(codes(query), ["ja", "ja-Hira", "ja-Kana"]);
  assert.deepEqual(codes("SR_LATN"), ["sr_latn"]);
  assert.deepEqual(codes("traditional chinese"), ["zh-Hant"]);
  assert.deepEqual(codes("简体中文"), ["zh-Hans"]);
  assert.deepEqual(codes("Kurdish"), ["ku-Kurmanji", "ku-Sorani"]);
  assert.deepEqual(codes("no such language"), []);
  assert.equal(filterLanguages(catalog, ""), catalog);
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
