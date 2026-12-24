import { test } from "node:test";
import assert from "node:assert/strict";
import {
  verOf,
  cmpVer,
  parseSha,
  assetNameFor,
  diskNameFor,
  pickLatest,
  looksLikeExe,
} from "./sync-binary.mjs";

const asset = (name, digest = "") => ({ name, size: 50_000_000, digest, browser_download_url: `https://example.invalid/${name}` });

test("版本号解析：去 v 前缀、容忍空白", () => {
  assert.equal(verOf("v1.7.0"), "1.7.0");
  assert.equal(verOf(" 1.7.0 "), "1.7.0");
  assert.equal(verOf("V2.0.1"), "2.0.1");
  assert.equal(verOf(""), "");
});

test("版本比较：数值段按数字比，不是字典序", () => {
  assert.equal(cmpVer("1.10.0", "1.9.0"), 1);
  assert.equal(cmpVer("1.5.0", "1.6.0"), -1);
  assert.equal(cmpVer("1.7.0", "1.7.0"), 0);
  assert.equal(cmpVer("1.7", "1.7.0"), -1); // 段少的视为更旧（上游 tag 恒为三段，这里只是定死行为）
  assert.equal(cmpVer("v2.0.0", "1.99.99"), 1);
});

test("资产名与落盘名", () => {
  assert.equal(assetNameFor("v1.7.0", "windows-amd64"), "miraihub-1.7.0-windows-x64.exe");
  assert.equal(diskNameFor("windows-amd64"), "miraihub.exe");
  assert.throws(() => diskNameFor("linux-amd64"), /没有 linux-amd64 的桌面包/);
});

test("sha256 旁路文件解析：`hash  filename` 与大写都吃", () => {
  assert.equal(parseSha("ABCD0123abcd0123abcd0123abcd0123abcd0123abcd0123abcd0123abcd0123  miraihub-1.7.0-windows-x64.exe").length, 64);
  assert.equal(parseSha("ABC".padEnd(64, "9")), "abc" + "9".repeat(61)); // 整串是 64 位十六进制 → 原样取用并转小写
  assert.equal(parseSha("not a checksum"), "");
  assert.equal(parseSha(null), "");
});

test("pickLatest：跳过 draft/prerelease，按 semver 取最大", () => {
  const rows = [
    { tag_name: "v1.8.0-rc1", prerelease: true, assets: [asset("miraihub-1.8.0-rc1-windows-x64.exe")] },
    { tag_name: "v1.6.0", assets: [asset("miraihub-1.6.0-windows-x64.exe")] },
    { tag_name: "v1.7.0", assets: [asset("miraihub-1.7.0-windows-x64.exe", "sha256:" + "a".repeat(64))] },
    { tag_name: "v1.6.5", draft: true, assets: [asset("miraihub-1.6.5-windows-x64.exe")] },
  ];
  const best = pickLatest(rows, "windows-amd64");
  assert.equal(best.tag, "v1.7.0");
  assert.equal(best.version, "1.7.0");
  assert.equal(best.sha256, "a".repeat(64)); // digest 去掉 sha256: 前缀并小写
  assert.equal(best.checksum, null);
});

test("pickLatest：版本对不上资产名的 release 不算数", () => {
  const rows = [
    { tag_name: "v9.9.9", assets: [asset("miraihub-9.9.8-windows-x64.exe")] }, // 上游贴错包名
    { tag_name: "v1.7.0", assets: [asset("miraihub-1.7.0-windows-x64.exe"), asset("miraihub-1.7.0-windows-x64.exe.sha256")] },
    { tag_name: "v1.7.1", assets: [asset("miraihub-1.7.1-android-arm64.apk")] }, // 没有 Windows 包
  ];
  const best = pickLatest(rows, "windows-amd64");
  assert.equal(best.tag, "v1.7.0");
  assert.ok(best.checksum, "应识别出 .sha256 旁路文件");
});

test("pickLatest：没有可用桌面包时返回 null", () => {
  assert.equal(pickLatest([{ tag_name: "v1.0.0", assets: [asset("other.zip")] }], "windows-amd64"), null);
  assert.equal(pickLatest([], "windows-amd64"), null);
});

test("looksLikeExe：MZ 头 + 体积下限，挡住 HTML 错误页", () => {
  const exe = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(2_000_000, 1)]);
  assert.equal(looksLikeExe(exe), true);
  assert.equal(looksLikeExe(Buffer.from("<html><body>404</body></html>")), false);
  assert.equal(looksLikeExe(Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(10)])), false); // 太小
  assert.equal(looksLikeExe(null), false);
});
