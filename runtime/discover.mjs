// runtime/discover.mjs — 找本机已经装好的 magpie
// ─────────────────────────────────────────────────────────────────────────────
// 为什么要它：用户明明装过 magpie，装了这个插件还让他再等 108 MB 下载，说不过去。
// 只做三件事：问正在跑的进程、问 PATH、看几个常见落点。每个候选都要
// `--version` 认得出是 magpie 才算，认不出就跳过，不猜。
//
// 为什么不能靠「安装目录」：上游 Windows 分发是单个 exe 文件，没有安装器、
// 没有注册表项、没有默认目录。所以「已装」这个状态在系统里根本不存在标记，
// 只能从运行中的进程与几个常见位置去找。
//
// 找不到不等于没有：exe 放在自定义文件夹且没在跑，就会走下载。那是兜底。

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const VERSION_RE = /^magpie\s+(\d+\.\d+\.\d+)/i;
const PROBE_TIMEOUT_MS = 4000;

/**
 * 跑一次 <exe> --version，认出是 magpie 就返回版本号，否则返回空串。
 * 为什么要有这一步：名字叫 magpie.exe 的东西不一定是 magpie，而且版本号也是
 * 要明示给用户看的（「用的你本机 v0.1.6177 那份」）。
 */
function probeVersion(exe) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child = null;
    const timer = setTimeout(() => { try { child && child.kill(); } catch { /* 忽略 */ } done(""); }, PROBE_TIMEOUT_MS);
    try {
      child = spawn(exe, ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      clearTimeout(timer);
      return done("");
    }
    child.stdout.on("data", (c) => { out += c.toString(); });
    child.stderr.on("data", (c) => { out += c.toString(); });
    child.on("error", () => { clearTimeout(timer); done(""); });
    child.on("exit", () => {
      clearTimeout(timer);
      const m = VERSION_RE.exec(out.trim());
      done(m ? m[1] : "");
    });
  });
}

function execOut(file, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        resolve(String(stdout || ""));
      });
    } catch { resolve(""); }
  });
}

/** 正在跑的 magpie 进程的 exe 路径（Windows 用 CIM，Unix 用 ps）。 */
async function fromRunningProcesses(platform) {
  const paths = [];
  if (platform === "win32") {
    const out = await execOut("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name LIKE 'magpie%'\" | Select-Object -ExpandProperty ExecutablePath",
    ]);
    for (const line of out.split(/\r?\n/)) if (line.trim()) paths.push(line.trim());
    return paths;
  }
  const out = await execOut("ps", ["-axo", "command="]);
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/)[0] || "";
    if (t && /magpie/i.test(t)) paths.push(t);
  }
  return paths;
}

/** PATH 里的 magpie。 */
async function fromPath(platform) {
  const paths = [];
  if (platform === "win32") {
    const out = await execOut("where.exe", ["magpie"]);
    for (const line of out.split(/\r?\n/)) if (line.trim()) paths.push(line.trim());
    return paths;
  }
  const out = await execOut("which", ["magpie"]);
  for (const line of out.split(/\r?\n/)) if (line.trim()) paths.push(line.trim());
  return paths;
}

/** 常见落点。上游没有安装器，这些都是「大多数人会放那儿」的地方，不是官方目录。 */
function fromCommonPlaces(platform, env) {
  const home = env.USERPROFILE || env.HOME || "";
  if (!home) return [];
  const out = [];
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    out.push(
      join(local, "Programs", "magpie", "magpie.exe"),
      join(local, "Programs", "Magpie", "magpie.exe"),
      join(home, "Desktop", "magpie-windows-amd64.exe"),
      join(home, "Downloads", "magpie-windows-amd64.exe"),
      join(home, "magpie-windows-amd64.exe"),
    );
  } else if (platform === "darwin") {
    out.push(
      join(home, ".local", "bin", "magpie"),
      "/opt/homebrew/bin/magpie",
      "/usr/local/bin/magpie",
      "/Applications/magpie.app/Contents/MacOS/magpie",
    );
  } else {
    out.push(
      join(home, ".local", "bin", "magpie"),
      "/usr/local/bin/magpie",
      "/usr/bin/magpie",
    );
  }
  return out;
}

/**
 * 找一份本机已有的 magpie。
 * 返回 { path, version } 或 null。绝不抛错：找不到、全认不出，都是 null。
 */
export async function discoverMagpie({ env = process.env, platform = process.platform, log = () => {} } = {}) {
  const seen = new Set();
  const candidates = [];
  const push = (p) => {
    const v = String(p || "").trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    candidates.push(v);
  };

  try {
    for (const p of await fromRunningProcesses(platform)) push(p);
  } catch (e) { log(`发现：查进程失败 ${e && e.message}`); }
  try {
    for (const p of await fromPath(platform)) push(p);
  } catch (e) { log(`发现：查 PATH 失败 ${e && e.message}`); }
  for (const p of fromCommonPlaces(platform, env)) push(p);

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const version = await probeVersion(p);
    if (!version) continue;
    return { path: p, version };
  }
  return null;
}
