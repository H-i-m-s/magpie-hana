// index.js — magpie-hana v2 App 入口
// ─────────────────────────────────────────────────────────────────────────────
// 职责：
//   1. 本体就位：app-data/bin/magpie.exe 不存在时才去取，取法按序为
//      「用户指定的路径 → vendor/ 里手工投放的那份 → 从官方分发站下载」。
//      已存在时绝不覆盖（否则会造成降级事故，见 doc/接手文档.md §6），
//      下载本身落在代理进程里（它有 external 网络，且不受宿主出站白名单约束）。
//   2. 托管 + 反代：拉起 runtime/proxy.mjs（local-machine），由它 spawn magpie web
//      —— 代理与 magpie 同在一个 job object，Hana 一停整体回收
//   3. 主题：订阅宿主主题 -> 映射成 magpie 的 CSS 变量 -> 推给代理注入
//   4. 工具 magpie：status / models / quotas / agents / use / start / stop / hidden
//   5. 生图供应商：把 magpie 网关接成 Hana 的媒体提供方（多媒体里出现 magpie）
//      出图与下载走本 App 自己的代理进程（runtime/proxy.mjs 的 /_hana/draw），
//      理由见 media/provider.mjs 的头注释。
//
// 红线（见 doc/接手文档.md §4）：
//   - 不碰用户的 ~/.config/magpie（靠便携 data/ 达成）
//   - 不抢 3425
//   - 不自动更新 exe
// ─────────────────────────────────────────────────────────────────────────────

import { defineApp } from "./sdk/app-contract/server-client.js";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// 平台差异（资产名、二进制名、可执行位）全在那一份里，这里不写 if (platform)。
import { platformInfo, SUPPORTED_PLATFORMS } from "./runtime/platform.mjs";
// 更新说明：内容来自 GitHub Release，不硬编码进界面（见 lib/update-check.mjs 顶部的来源说明）。
import { createUpdateCheck } from "./lib/update-check.mjs";

const APP_ID = "magpie-hana";
const APP_VERSION = "0.6.0";

const PROXY_ENTRY = "runtime/proxy.mjs";
// vendor/ 是个「手工投放点」：包内不带二进制（2026-12-13 起）。用户离线部署时
// 把上游那一份按原名放进去，启动时会复制进 bin/。文件名按平台定，见 runtime/platform.mjs
// （Windows 是 magpie-windows-amd64.exe，macOS 是 magpie-cli-darwin-arm64 这类）。
// 与 manifest 里 contributes.cards[].service.id 一致：宿主据此把卡片挂到本服务
const SERVICE_ID = "magpie-ui";

const READY_MAX_MS = 90_000;
// 取本体期间的续期：只要进度还在涨，就按这个额度一直续，不拿就绪预算卡它。
const PROVISION_KEEPALIVE_MS = 40_000;
const READY_POLL_MS = 400;
const RETRY_DELAYS_MS = [3_000, 10_000, 30_000, 60_000];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 取查询串参数。宿主不同版本给的形状不一样：新的有 c.req.query(name)，老一点的只有
// c.req.url。两条都试，都取不到就返回 null（当没传）。
function queryOf(c, name) {
  try { if (typeof c?.req?.query === "function") return c.req.query(name); } catch { /* 往下试 */ }
  try { return new URL(String(c?.req?.url || ""), "http://localhost").searchParams.get(name); } catch { return null; }
}

export const name = APP_ID;

export default defineApp(async (sdk) => {
  const fire = (p) => { try { if (p && typeof p.catch === "function") p.catch(() => {}); } catch { /* 忽略 */ } };
  const log = (m) => fire(sdk.logger?.info?.(`[${APP_ID}] ${m}`));
  const warn = (m) => fire(sdk.logger?.warn?.(`[${APP_ID}] ${m}`));
  const err = (m) => fire(sdk.logger?.error?.(`[${APP_ID}] ${m}`));
  const msgOf = (e) => (e && e.message ? String(e.message) : String(e));

  const dataDir = sdk.dataDir;
  if (typeof dataDir !== "string" || !dataDir) throw new Error("magpie-hana: sdk.dataDir 缺失");
  // 安装目录（只读）。用 fileURLToPath 而不是手工剥前导斜杠——
  // Windows 上后者会得到 C:/... 而非 C:\...，且对含空格的路径不够稳。
  const appRoot = dirname(fileURLToPath(import.meta.url));
  const binDir = join(dataDir, "bin");
  // 平台描述（资产名、二进制名、可执行位）。认不出的平台先记着，等真要启动时再报：
  // 在装载期就 throw 会让整个 App failed，连状态页都看不到原因。
  let PLATFORM = null;
  let platformError = "";
  try { PLATFORM = platformInfo(); } catch (e) { platformError = msgOf(e); }
  const exePath = join(binDir, PLATFORM ? PLATFORM.binary : "magpie.exe");
  const magpieDataDir = join(binDir, "data");
  const runtimeFile = join(dataDir, "runtime.json");
  const uiFile = join(dataDir, "ui.json");
  // 上次停在 magpie 的哪一页。这份记录由代理进程（runtime/proxy.mjs）写，
  // 它与 App 共用同一个 dataDir（代理的 cwd 就是这个目录）。
  const viewFile = join(dataDir, "view.json");
  // 自动发现并采用的本机 magpie 记在这里（由代理写入）。它属于环境事实，不是用户设置，
  // 所以与 ui.json 分开：用户没填过，输入框里就不该冒出别人的路径。
  const discoveredFile = join(dataDir, "discovered.json");

  log(`apply | dataDir=${dataDir} | appRoot=${appRoot} | v${APP_VERSION}`);

  // ── 更新说明（去 GitHub 看有没有新版）──────────────────────────────────────
  // 当前版本只认包根的 manifest.json：release/ 那套工具链把它定为唯一事实源
  // （入包的 zip 里带的就是它，tag 与发布门禁也认它）。上面那个 APP_VERSION 是本
  // App 自己的代码版本，跟发出去的版本不是一回事，历史上漂过，不参与判断。
  const readAppVersion = () => {
    try {
      const text = readFileSync(join(appRoot, "manifest.json"), "utf8").replace(/^\uFEFF/, "");
      return String(JSON.parse(text)?.version || "");
    } catch (e) {
      warn(`manifest.json 读不到，版本号留空：${msgOf(e)}`);
      return "";
    }
  };
  const appVersion = readAppVersion();
  // 出站只能走宿主的受控通道：v2 App 的子进程没开 --net，裸 fetch 会被运行时直接拒掉，
  // 报出来还只是一句「fetch failed」。能去哪些域名写在 manifest.json 的 network.allowedHosts。
  const netFetch = typeof sdk?.network?.fetch === "function" ? (url, init) => sdk.network.fetch(url, init) : null;
  if (!netFetch) warn("宿主没有给出站网络通道 sdk.network.fetch，更新检查会直说没有网络能力");
  // 那边的 log 形状是 log(level, message)，与本文件的 log/warn/err 不同，转一道。
  const ucLog = (level, ...args) => (level === "warn" ? warn : log)(`更新说明：${args.join(" ")}`);
  const updateCheck = createUpdateCheck({ dataDir, appVersion, log: ucLog, fetchImpl: netFetch });

  // ── 状态 ──────────────────────────────────────────────────────────────────
  const state = {
    phase: "idle",           // idle | starting | ready | error | disabled
    runtimeId: null,
    proxyPort: 0,
    upstreamPort: 0,
    magpieVersion: "",
    magpiePid: null,
    lastError: null,
    startPromise: null,
    retryIdx: 0,
    themeAttr: "",
    themeChoice: "auto",     // 主题：auto（跟随 Hana）| 具体主题名
    hidden: ["library", "sessions"],
    view: "",                // 上次停在 magpie 的哪一页（由代理落盘，见 runtime/proxy.mjs）
    exeSource: "",           // bin | configured | discovered | vendor | download
    exeOverride: "",         // 用户在设置页指定的 exe 路径（空 = 没指定）
    discoveredPath: "",      // 自动发现并采用的本机 magpie（discovered.json 里那条）
    discoveredVersion: "",   // 那一份的版本（--version 认出来的）
    ignoreDiscovered: false, // 用户说过「别用我本机的 magpie」
    provision: null,         // 代理报上来的取本体进度（只转给界面看）
    seeding: null,
    mediaOk: null,           // 生图供应商注册结果（null = 还没跑）
    mediaProvider: "",
    mediaError: "",
  };
  {
    const ui = readUi();
    state.hidden = ui.hidden;
    state.themeChoice = ui.theme;
    state.exeOverride = ui.exePath;
    state.ignoreDiscovered = ui.ignoreDiscovered;
    state.view = readSavedView();
  }

  function readUi() {
    try {
      if (existsSync(uiFile)) {
        const j = JSON.parse(readFileSync(uiFile, "utf8"));
        return {
          hidden: Array.isArray(j.hidden) ? j.hidden : ["library", "sessions"],
          theme: typeof j.theme === "string" && j.theme ? j.theme : "auto",
          exePath: typeof j.exePath === "string" ? j.exePath : "",
          ignoreDiscovered: j.ignoreDiscovered === true,
        };
      }
    } catch { /* 忽略 */ }
    return { hidden: ["library", "sessions"], theme: "auto", exePath: "", ignoreDiscovered: false };
  }

  function saveUi() {
    try {
      writeFileSync(uiFile, JSON.stringify({
        hidden: state.hidden, theme: state.themeChoice,
        // 空串不落盘：没有指定就是没有，别给下一版留一个「空路径」的尾巴。
        ...(state.exeOverride ? { exePath: state.exeOverride } : {}),
        ...(state.ignoreDiscovered ? { ignoreDiscovered: true } : {}),
      }, null, 2), "utf8");
    } catch (e) { warn(`保存 ui.json 失败：${msgOf(e)}`); }
  }

  // 自动发现并采用的本机 magpie（代理写完落盘在 dataDir/discovered.json）。
  // 文件不在、路径被删、用户说过不要：都当没有，回到默认。
  function readDiscovered() {
    if (state.ignoreDiscovered) return null;
    try {
      if (!existsSync(discoveredFile)) return null;
      const j = JSON.parse(readFileSync(discoveredFile, "utf8"));
      const p = j && typeof j.path === "string" ? j.path : "";
      if (!p || !existsSync(p)) return null;
      return { path: p, version: typeof j.version === "string" ? j.version : "" };
    } catch { return null; }
  }

  // ── 本体就位（绝不在已存在时覆盖，见 doc §6）────────────────────────────
  // 返回 { path, source }。source 取值：
  //   bin        已经在 app-data/bin 里（绝大多数情况，什么都不做）
  //   configured 用户在设置页指了一个本机 magpie
  //   discovered 上次自动发现的本机 magpie（用户没指定时才会看它）
  //   vendor     用户手工把 exe 放进了 vendor/（离线部署兜底）
  //   download   以上都没有，交给代理进程去官方分发站取（取之前代理还会再找一次本机）
  // 为什么不在这里下：AppHost 的出站白名单只列了 127.0.0.1 / GitHub，
  // 而且 sdk.network 的响应上限是 8MB；代理进程是 network: external，不受这两条约束。
  // 判定顺序（2026-12-14 调整）：
  //   configured（你手填的） > discovered（自动发现的本机 magpie） > bin（App 自己那份）
  //   > vendor（手工投放） > download
  // 为什么把显式选择放到 bin 前面：以前 bin 一到就先返回，用户在设置页填了路径也不生效，
  // 点了「找本机的」也切不过去。
  function resolveExe() {
    if (!PLATFORM) {
      const e = new Error(platformError
        || `这个平台（${process.platform}/${process.arch}）还没有接上：目前支持 ${SUPPORTED_PLATFORMS.join(", ")}`);
      e.code = "unsupported-platform";
      throw e;
    }

    const override = String(state.exeOverride || "").trim();
    if (override) {
      // 指定了就只认它。静默回退会让人以为自己的设置生效了，
      // 而实际跑的是另一份——出问题时根本对不上账。
      if (!existsSync(override)) {
        const e = new Error(`你指定的 magpie 路径不存在：${override}。请到设置页改回默认或换一个。`);
        e.code = "bad-exe-path";   // 配置错，不是环境抖动：别拿重试退避去浪费她一分钟
        throw e;
      }
      log(`用你指定的 magpie：${override}`);
      return { path: override, source: "configured" };
    }

    // 自动发现的本机 magpie（用户没叫停时才看）。
    const found = readDiscovered();
    if (found) {
      log(`用本机已有的 magpie：${found.path}${found.version ? `（${found.version}）` : ""}`);
      return { path: found.path, source: "discovered", version: found.version };
    }

    // App 数据目录里那份（首次运行时取到、之后由 magpie 自己更新的）。
    if (existsSync(exePath)) return { path: exePath, source: "bin" };

    // 手工投放点用上游的资产名：Windows 是 magpie-windows-amd64.exe，
    // macOS/Linux 是 magpie-cli-<os>-<arch>（见 runtime/platform.mjs）。
    const vendor = join(appRoot, "vendor", PLATFORM.asset);
    if (existsSync(vendor)) return { path: copyVendorExe(vendor), source: "vendor" };

    return { path: exePath, source: "download" };
  }

  // 把手工投放的那份搬进 bin/，返回落点。
  function copyVendorExe(vendor) {
    mkdirSync(binDir, { recursive: true });
    // 先拷到临时名，再落定；全程不碰已存在的目标。
    // 临时名刻意避开 ".new"："magpie.exe.new" 是 magpie 自己的待安装包
    // （internal/update 的 StageBinary 就用这个名）。播种时机若恰好在它换名
    // 安装的那一瞬间（exe 暂时不在），用 .new 会把人家下好的新版覆盖掉。
    const tmp = exePath + ".hana-seed";
    if (existsSync(tmp)) { try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ } }
    copyFileSync(vendor, tmp);
    if (existsSync(exePath)) {  // 并发播种：别人先落了，放弃自己的那份
      try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
      return exePath;
    }
    copyFileSync(tmp, exePath);
    try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    log(`已从 vendor 播种 exe：${exePath}（${statSync(exePath).size} 字节）`);
    return exePath;
  }

  // ── 代理 HTTP 调用（本进程 <-> proxy.mjs）─────────────────────────────────
  // 这是「调本 App 自己已注册的受管服务」，用 sdk.runtime.fetch：宿主把 origin
  // 固定为该记录的 127.0.0.1:<port>，每次重查 app/runtime.execute 授权。
  // runtime.fetch 需 runtimeId；尚未拿到时退回 network.fetch（同机回环，清单已允许）。
  async function proxyJson(path, init) {
    if (!state.proxyPort) throw new Error("代理未就绪");
    const opts = { timeoutMs: 10000, ...init };
    let res;
    if (state.runtimeId && sdk.runtime && typeof sdk.runtime.fetch === "function") {
      res = await sdk.runtime.fetch(state.runtimeId, path, opts);
    } else {
      res = await sdk.network.fetch(`http://127.0.0.1:${state.proxyPort}${path}`, {
        maxResponseBytes: 4 * 1024 * 1024,
        ...opts,
      });
    }
    const text = await res.text();
    return JSON.parse(text);
  }

  // 上游 magpie 网关（3425）的 JSON —— 工具用
  async function gatewayJson(path, timeoutMs = 12000) {
    const url = `http://127.0.0.1:3425${path}`;
    const res = await sdk.network.fetch(url, { timeoutMs, maxResponseBytes: 4 * 1024 * 1024 });
    if (!res.ok) throw new Error(`${path} 返回 ${res.status}`);
    return JSON.parse(await res.text());
  }

  async function gatewayUp() {
    try {
      const r = await sdk.network.fetch("http://127.0.0.1:3425/", { timeoutMs: 4000, maxResponseBytes: 65536 });
      if (!r.ok) return null;
      const j = JSON.parse(await r.text());
      return j && j.name === "magpie" ? j : null;
    } catch { return null; }
  }

  // ── 启动代理（它内部会拉起 magpie web）───────────────────────────────────
  async function startOnce(attempt, reusePort = false) {
    if (!sdk.runtime || typeof sdk.runtime.start !== "function") {
      throw new Error("宿主 ctx.runtime 不可用（app/runtime.execute 未授予或宿主过旧）");
    }
    // 不自己预检能力：授权与否由 runtime.start 报错，那才是权威的。

    await releaseStaleRuntime();
    // 本体就位（已存在就什么也不做）。没有任何一份时走 download：
    // 不在这里抛错，把取本体这件事交给代理——它才有不限大小的外网。
    const resolved = resolveExe();
    state.exeSource = resolved.source;
    state.discoveredPath = resolved.source === "discovered" ? resolved.path : "";
    state.discoveredVersion = resolved.source === "discovered" ? (resolved.version || "") : "";
    mkdirSync(magpieDataDir, { recursive: true });

    const port = pickProxyPort(reusePort);
    const lastView = state.view || readSavedView();
    const readyMarker = "MAGPIE_HANA_READY:" + randomBytes(16).toString("base64url");

    log(`启动受管 runtime（attempt ${attempt}，代理端口 ${port}${reusePort ? "，延用上次的" : ""}，本体来源 ${resolved.source}）`);
    let rt;
    try {
      rt = await sdk.runtime.start({
        runtime: "node",
        entry: PROXY_ENTRY,
        profile: "local-machine",
        network: "external",
        cwd: dataDir,
        args: [
          `--exe=${resolved.path}`,
          `--cwd=${binDir}`,
          `--port=${port}`,
          `--marker=${readyMarker}`,
          `--hidden=${state.hidden.join(",")}`,
          `--theme=${state.themeChoice || "auto"}`,
          `--view=${lastView}`,
          // 没有本体时让代理自己取：它会先报 provisioning，取完再 spawn。
          ...(resolved.source === "download" ? ["--provision=1"] : []),
        ],
        service: { id: SERVICE_ID, port, readyMarker },
      });
    } catch (e) {
      const raw = msgOf(e);
      const code = /not authorized|authoriz|DENIED|declined/i.test(raw) ? "未授权" : "启动失败";
      throw new Error(`宿主拒绝启动受管 runtime（${code}）：${raw}`);
    }
    state.runtimeId = rt?.runtimeId || rt?.id || null;
    log(`运行时 id = ${state.runtimeId}`);
    // 端口是我们自己选的，当场就能确定——不用等状态查询回报。
    // （早期版本这里有死锁：查询要先有端口、端口要等查询，白等满 90s）
    state.proxyPort = port;

    // 等代理就绪 + 上游 magpie 就绪
    let deadline = Date.now() + READY_MAX_MS;
    let lastProbeErr = null;
    let tick = 0;
    while (Date.now() < deadline) {
      // 代理自己没监听起来（比如端口被占）会立刻退场，退场码 7 是这套约定里的
      // 「端口被占」（见 proxy.mjs）。不在这里早退的话，就得干等满 90 秒超时。
      if (++tick % 4 === 0) {
        const ex = await runtimeExitInfo();
        if (ex) {
          const e = new Error(ex.exitCode === 7
            ? `代理端口被占用（退出码 7）`
            : `代理进程已退出（state=${ex.state} exitCode=${ex.exitCode}）`);
          e.code = ex.exitCode === 7 ? "port-busy" : "proxy-exited";
          throw e;
        }
      }
      try {
        const st = await proxyJson("/_hana/status");
        state.upstreamPort = st.upstreamPort || 0;
        state.magpiePid = st.magpiePid || null;
        state.provision = st.provision || null;
        if (st.phase === "ready" && state.upstreamPort) {
          state.phase = "ready";
          state.lastError = null;
          state.retryIdx = 0;
          saveRuntime();
          log(`就绪：代理 ${state.proxyPort} -> magpie ${state.upstreamPort}`);
          return;
        }
        if (st.phase === "error") {
          // 取本体失败是致命错误，不能当成「代理还没起来」继续空等：
          // 就绪预算再长也不会让一次校验失败自己变好。
          throw new Error(String(st.error || "magpie 启动失败"));
        }
        // 正在取本体：进度还在走就把预算续上（107MB 要几十秒到几分钟）。
        if (st.phase === "provisioning") {
          deadline = Date.now() + PROVISION_KEEPALIVE_MS;
          lastProbeErr = null;
          await sleep(READY_POLL_MS * 2);
          continue;
        }
        lastProbeErr = null;
      } catch (e) {
        const m = msgOf(e);
        // 上游自己的错误（magpie 崩了、取本体失败）就直接放弃，不要空等
        if (/magpie 启动失败|magpie 退出|spawn 失败|可执行文件不存在|取本体/.test(m)) throw e;
        if (e && (e.code === "port-busy" || e.code === "proxy-exited")) throw e;
        lastProbeErr = m;  // 代理还没起来，继续等
      }
      await sleep(READY_POLL_MS);
    }
    throw new Error(
      `${READY_MAX_MS / 1000}s 内未就绪` +
      (lastProbeErr ? `（最后一次探测：${lastProbeErr}）` : ""));
  }

  function saveRuntime() {
    try {
      writeFileSync(runtimeFile, JSON.stringify({
        proxyPort: state.proxyPort,
        upstreamPort: state.upstreamPort,
        magpieVersion: state.magpieVersion,
        updatedAt: new Date().toISOString(),
      }, null, 2), "utf8");
    } catch { /* 忽略 */ }
  }

  // 上次运行留下的端口/上次停在哪一页。读失败一律当「没记过」。
  function readRuntime() {
    try {
      if (!existsSync(runtimeFile)) return {};
      return JSON.parse(readFileSync(runtimeFile, "utf8")) || {};
    } catch { return {}; }
  }

  // 上次停在的页（代理落盘的那份）。空串 = 还没记过。
  function readSavedView() {
    try {
      if (!existsSync(viewFile)) return "";
      const j = JSON.parse(readFileSync(viewFile, "utf8"));
      const v = j && j.view;
      return typeof v === "string" ? v : "";
    } catch { return ""; }
  }

  // ── 代理端口为什么要跨重启钉住（2026-10-10）─────────────────────────────
  // 卡片里的 magpie 是从 iframe 直连代理的 http://127.0.0.1:<port>，而浏览器
  // 按「源」隔离 localStorage。端口每次随机 = 每次打开卡片都是一个全新的源，
  // magpie 自己记的那些页内偏好（用量子页、设置分区、排序、折叠……它写了
  // 二十多处 localStorage）就永远读不回来。
  // 用回同一个端口 = 同一个源，它自己的记忆就活了；上游端口同理（见
  // proxy.mjs 的钉端口注释）。
  //
  // 【谁来判断端口空不空（2026-10-10，踩过坑）】
  // 一开始这里自己用 net.createServer().listen() 去探端口，App 进程直接报
  // ERR_ACCESS_DENIED（at createServerHandle / Server.setupListenHandle）——
  // v2 App 自己的进程跑在 Node 权限模型下，**不允许监听端口**
  // （见 sdk/app-process-capabilities.js；监听是子进程的权利）。
  // 所以 App 只做「声明」：把想用的端口交给代理去绑；绑不上时代理以退出码 7
  // 回话（见 proxy.mjs 的 server.on("error")），这里再换一个重试。
  // 这也是本仓已有的先例：comfyui-hana 的 port-busy / exitCode 7 同一套。
  function pickProxyPort(reuse) {
    const prev = Number(readRuntime().proxyPort) || 0;
    if (reuse && prev) return prev;
    return 41000 + Math.floor(Math.random() * 8000);
  }

  // 代理是不是已经退场了、退场码是多少。读不到就返回 null（当作「还不知道」）。
  async function runtimeExitInfo() {
    try {
      if (!state.runtimeId || typeof sdk.runtime?.get !== "function") return null;
      const info = await sdk.runtime.get(state.runtimeId);
      if (!info) return null;
      if (info.state === "exited" || info.state === "failed" || info.state === "stopped") {
        return { state: info.state, exitCode: typeof info.exitCode === "number" ? info.exitCode : null };
      }
      return null;
    } catch { return null; }
  }

  async function ensureStarted() {
    if (state.phase === "ready") return true;
    if (state.startPromise) return state.startPromise;
    state.phase = "starting";
    state.startPromise = (async () => {
      let last = null;
      // reusePort：第一次试「上次那个端口」（为了稳定的源），之后一律换新的。
      // portBusyLeft：换端口重来的预算。它与「启动重试」是两回事：
      //   端口被占是环境问题，换个端口就好，不计入退避重试；
      //   但也不能无上限，免得在一个抢不到的端口段里转圈。
      let reusePort = true;
      let portBusyLeft = 3;
      for (let i = 0; i < RETRY_DELAYS_MS.length + 1; i++) {
        try {
          await startOnce(i + 1, reusePort);
          return true;
        } catch (e) {
          last = e;
          state.lastError = msgOf(e);
          err(`启动失败（第 ${i + 1} 次）：${state.lastError}`);
          reusePort = false;   // 反正接下来一定换端口
          // 路径指错了、平台没接上，都是定了的事，不是环境抖动：重试四次只是把同一个错误重复四遍。
          if (e && (e.code === "bad-exe-path" || e.code === "unsupported-platform")) {
            state.phase = "error";
            throw e;
          }
          if (e && e.code === "port-busy" && portBusyLeft > 0) {
            portBusyLeft -= 1;
            log(`上次那个端口被占了，换个端口重试（这一趟会是新的源，magpie 自己的记忆这一轮读不回来）`);
            i -= 1;   // 不消耗退避重试次数：这是环境问题，不是我们的毛病
            await sleep(300);
            continue;
          }
          if (i < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[i]);
        }
      }
      state.phase = "error";
      throw last || new Error("启动失败");
    })();
    try { return await state.startPromise; }
    finally { state.startPromise = null; }
  }

  async function stopRuntime() {
    // 先让代理自己优雅退出（它会带走 magpie），再通知宿主回收进程树
    try { if (state.proxyPort) await proxyJson("/_hana/quit", { method: "POST", body: "{}" }); } catch { /* 代理可能已不在 */ }
    await sleep(400);
    try {
      if (state.runtimeId && sdk.runtime?.stop) await sdk.runtime.stop(state.runtimeId);
    } catch (e) { warn(`停止 runtime 失败：${msgOf(e)}`); }
    state.runtimeId = null; state.proxyPort = 0; state.upstreamPort = 0;
    state.magpiePid = null; state.phase = "idle";
  }

  // 重载时宿主会卸载旧实例；但收尾是异步的，新一次 start 可能撞上还没释放的
  // 服务名（"already has an active managed service"）。这里先主动清一次。
  async function releaseStaleRuntime() {
    if (!state.runtimeId) return;
    const old = state.runtimeId;
    state.runtimeId = null; state.proxyPort = 0; state.upstreamPort = 0; state.magpiePid = null;
    try { if (sdk.runtime?.stop) await sdk.runtime.stop(old); } catch { /* 已被宿主回收 */ }
  }

  // ── 主题 ──────────────────────────────────────────────────────────────────
  // 主题不再由服务端推色号（那样会把用户换过的主题写死）。改由 proxy.mjs 注入
  // 的客户端脚本向宿主 /api/apps/theme.css 取当前主题的真实变量再映射。
  // 这里只留一个“外观”开关：托盘/系统偏好是亮还是暗，供代理的等待页兜底。
  function applyThemeSnapshot(snap) {
    try {
      state.themeAttr = String(snap?.appearance || "").includes("light") ? "light" : "dark";
      fire(proxyJson("/_hana/theme", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appearance: state.themeAttr }),
      }).catch(() => {}));
    } catch { /* 忽略 */ }
  }

  // 订阅宿主主题快照（浏览器 SDK 侧也会自己刷新，这里只是尽早拿到 appearance）
  try {
    if (sdk.bus && typeof sdk.bus.subscribe === "function") {
      fire(sdk.bus.subscribe((ev) => {
        if (ev && ev.type === "app_event" && ev.themeSnapshot) applyThemeSnapshot(ev.themeSnapshot);
      }));
    }
  } catch { /* 忽略 */ }

  // ── 工具 ──────────────────────────────────────────────────────────────────
  const ACTIONS = ["status", "models", "quotas", "agents", "use", "start", "stop", "hidden", "update-check"];

  async function actStatus() {
    const up = await gatewayUp();
    let proxy = null;
    try { if (state.proxyPort) proxy = await proxyJson("/_hana/status"); } catch { /* 忽略 */ }
    let plug = null;
    try { plug = await proxyJson("/api/plugins"); } catch { /* 忽略 */ }
    const lines = [
      `托管的 magpie：${state.phase}`,
      `代理端口：${state.proxyPort || "—"}`,
      `magpie 网页：${state.upstreamPort ? `127.0.0.1:${state.upstreamPort}` : "—"}`,
      `网关 3425：${up ? `活着（v${up.version}，${up.models} 个模型）` : "不可达"}`,
      `插件运行时：${plug ? `${plug.bun ? `bun ${plug.bunVersion || "?"}` : "缺 bun（首次装插件会先下载约 90MB）"}${plug.mirror ? "，国内镜像开" : "，国内镜像关"}（已装 ${(plug.plugins || []).length} 个）` : "—"}`,
      // 只读缓存：卡片首屏那几个接口每次回源要 300~500ms（magpie 自己的开销），
      // 代理层挡一层后基本是 1~3ms。命中数不清零地長，作废数就是「改过几次设置」。
      `只读缓存：${proxy?.cache ? `${proxy.cache.entries} 条在缓 / 命中 ${proxy.cache.hit}，过期回源 ${proxy.cache.stale}（后台刷新 ${proxy.cache.refresh}），因写入作废 ${proxy.cache.cleared} 次，首次回源 ${proxy.cache.miss}` : "—"}`,
      `magpie 进程：${state.magpiePid || proxy?.magpiePid || "—"}`,
      `隐藏的功能：${state.hidden.join(", ") || "（无）"}`,
      `平台：${PLATFORM
        ? `${PLATFORM.label} ${PLATFORM.arch} · ${PLATFORM.asset}${PLATFORM.verified ? "（已实测）" : "（未实测）"}`
        : (platformError || `${process.platform}/${process.arch}`)}`,
      `magpie 本体：${exeSourceLabel()}`,
      `记住的页面：${proxy?.view || readSavedView() || "（还没记过）"}`,
    ];
    if (state.lastError) lines.push(`最近错误：${state.lastError}`);
    return { text: lines.join("\n"), data: { phase: state.phase, proxy, gateway: up } };
  }

  // magpie 的默认模型列表只含对话模型，媒体模型要按 kind 过滤才会列出来。
  // 工具如果只报默认列表，Agent 会以为 magpie 不会生图、不会说人话。
  const MEDIA_KINDS = [
    ["image", "图片"],
    ["video", "视频"],
    ["speech", "语音合成"],
    ["transcription", "语音识别"],
  ];

  async function actModels() {
    const j = await gatewayJson("/v1/models");
    const list = Array.isArray(j.data) ? j.data : [];
    const groups = await Promise.all(MEDIA_KINDS.map(async ([kind, label]) => {
      try {
        const r = await gatewayJson(`/v1/models?kind=${kind}`);
        return { kind, label, list: Array.isArray(r.data) ? r.data : [] };
      } catch (e) {
        return { kind, label, list: [], error: msgOf(e) };
      }
    }));

    const parts = [`对话（${list.length} 个）：`];
    parts.push(list.length
      ? list.map((m) => `• ${m.id}${m.display_name ? `  （${m.display_name}）` : ""}`).join("\n")
      : "（没有可用的对话模型）");
    const mediaData = {};
    for (const g of groups) {
      mediaData[g.kind] = g.list;
      if (!g.list.length && !g.error) continue;
      parts.push("");
      parts.push(`${g.label}（${g.list.length} 个）：`);
      parts.push(g.list.length
        ? g.list.map((m) => `• ${m.id}${m.display_name ? `  （${m.display_name}）` : ""}`).join("\n")
        : `（没取到：${g.error}）`);
    }
    const total = list.length + groups.reduce((n, g) => n + g.list.length, 0);
    return { text: `magpie 当前提供 ${total} 个模型：\n${parts.join("\n")}`, data: { models: list, media: mediaData } };
  }

  async function actQuotas() {
    const j = await gatewayJson("/v1/magpie/quotas");
    const list = Array.isArray(j.data) ? j.data : [];
    if (!list.length) return { text: "没有可报告的订阅额度。", data: { quotas: [] } };
    const text = list.map((q) => {
      const wins = (q.windows || []).map((w) => w.display || `${w.used}/${w.limit} ${w.unit || ""}`).join(" · ");
      return `• ${q.name || q.provider}${q.plan ? `（${q.plan}）` : ""}：${wins || "—"}`;
    }).join("\n");
    return { text: `订阅额度：\n${text}`, data: { quotas: list } };
  }

  async function actAgents() {
    // 用 magpie ls 需要外部命令能力；这里退回网关模型清单做来源分组
    const j = await gatewayJson("/v1/models");
    const list = Array.isArray(j.data) ? j.data : [];
    const byProvider = {};
    for (const m of list) {
      const p = String(m.id || "").split("/")[0] || "?";
      (byProvider[p] ||= []).push(m.id);
    }
    const text = Object.entries(byProvider)
      .map(([p, ids]) => `• ${p}：${ids.length} 个模型`)
      .join("\n");
    return { text: `可用来源：\n${text}\n\n（查看/切换某个 agent 的具体模型请在 Magpie 工作区里操作）`, data: { byProvider } };
  }

  async function actHidden(args) {
    if (Array.isArray(args.hidden)) {
      state.hidden = args.hidden.map(String);
      saveUi();
      if (state.proxyPort) {
        try {
          await proxyJson("/_hana/hide", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ hidden: state.hidden }),
          });
        } catch (e) { warn(`推送隐藏设置失败：${msgOf(e)}`); }
      }
      return { text: `已隐藏：${state.hidden.join(", ") || "（无）"}`, data: { hidden: state.hidden } };
    }
    return { text: `当前隐藏：${state.hidden.join(", ") || "（无）"}`, data: { hidden: state.hidden } };
  }

  // 本体来源：指定本机已有的 magpie，或改回默认（传空串）。
  // 只改记录，不自动重启：指定一份正被别的 magpie 占着的 exe 时重启会失败，
  // 那一步该由用户自己按「启动」来承担，不藏在保存动作里。
  async function actSetExe(args) {
    const raw = typeof args.path === "string" ? args.path.trim() : "";
    if (raw) {
      if (!existsSync(raw)) throw new Error(`这个路径不存在：${raw}`);
      if (!/\.exe$/i.test(raw)) throw new Error(`要的是 magpie 的 exe 文件：${raw}`);
    }
    state.exeOverride = raw;
    saveUi();
    return {
      text: raw
        ? `已改用你指定的 magpie：${raw}（下次启动生效）`
        : "已改回默认：用本 App 数据目录里的那份",
      data: { exePath: raw, source: state.exeSource },
    };
  }

  // 自动发现那一条：用还是不用。两个方向都把旧发现记录清掉（要么不用了，要么重找一遍）。
  async function actSetDiscovered(args) {
    const ignore = !!(args && args.ignore === true);
    state.ignoreDiscovered = ignore;
    saveUi();
    try { if (existsSync(discoveredFile)) rmSync(discoveredFile, { force: true }); } catch { /* 忽略 */ }
    state.discoveredPath = "";
    return {
      text: ignore
        ? "已改为：不用本机那份 magpie，由本 App 自己取（下次启动生效）。"
        : "已改为：优先用本机已装的 magpie，找不到再自己取（下次启动生效）。",
      data: { ignoreDiscovered: ignore },
    };
  }

  // 本体从哪来，一句话说清（工具与设置页共用）。
  function exeSourceLabel() {
    switch (state.exeSource) {
      case "configured": return `你指定的 ${state.exeOverride}`;
      case "discovered": return `本机已装的 magpie：${state.discoveredPath}`;
      case "vendor": return "vendor/ 里投放的那份（已复制进数据目录）";
      case "download": {
        const p = state.provision;
        if (p && p.active && p.total > 0) {
          return `正在获取：${(p.got / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB`;
        }
        if (p && p.phase === "done") return "首次运行时获取的（已在数据目录）";
        return "正在获取（首次运行）";
      }
      case "bin": return "数据目录里的那份";
      default: return "—";
    }
  }

  // 主题：auto = 跟随 Hana 当前主题；否则用指定的命名主题（青夜/暖纸/…）。
  // 注意：只收 Hana 真正存在的主题名。"light"/"dark" 不是 Hana 主题
  // （宿主对它们返回空 CSS），它们属于 magpie 自己的外观开关。
  async function actTheme(args) {
    const VALID = new Set([
      "auto", "warm-paper", "new-warm-paper", "midnight", "midnight-contrast",
      "high-contrast", "grass-aroma", "contemplation", "absolutely", "delve",
      "deep-think", "coral",
    ]);
    if (typeof args.theme === "string" && args.theme) {
      if (!VALID.has(args.theme)) {
        throw new Error(`未知主题：${args.theme}（可选：${[...VALID].join(", ")}）`);
      }
      state.themeChoice = args.theme;
      saveUi();
      if (state.proxyPort) {
        try {
          await proxyJson("/_hana/theme", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ theme: state.themeChoice }),
          });
        } catch (e) { warn(`推送主题失败：${msgOf(e)}`); }
      }
    }
    const label = state.themeChoice === "auto" ? "自动（跟随 Hana）" : state.themeChoice;
    return { text: `主题：${label}`, data: { theme: state.themeChoice } };
  }

  async function actStart() {
    await ensureStarted();
    return actStatus();
  }

  // 工具路径专用的起法。
  // 为什么不能直接 await：工具请求来自模型循环（走 tool-call 那一帧），宿主会把当次调用
  // 的 callToken/taskId 一并塞进 runtime 启动参数，而 local-machine profile 明确拒收这些
  // 字段，实测原文：
  //   Local-machine execution does not accept readRoots, writeRoots, callToken, or taskId scope inputs.
  // （apply 里和卡片/路由那条路上的启动没有调用令牌，一直没事；只有工具这条路会撞上。）
  // 所以把启动挪到这一帧之外再发起：工具立刻回「已安排」，之后用 status 看真实结果。
  function actStartDeferred() {
    if (state.phase === "ready" && state.proxyPort) {
      return { text: "托管的 magpie 已经在跑。", data: { phase: state.phase, scheduled: false } };
    }
    const t = setTimeout(() => {
      ensureStarted().catch((e) => err(`后台启动失败：${msgOf(e)}`));
    }, 500);
    if (t && typeof t.unref === "function") t.unref();
    return {
      text: "已安排启动托管的 magpie（正常几秒内就绪，冷启动可能要十几秒），稍后用 action=status 看结果。",
      data: { phase: state.phase, scheduled: true },
    };
  }

  async function actStop() {
    await stopRuntime();
    return { text: "托管的 magpie 已停止。", data: { phase: state.phase } };
  }

  async function actUpdateCheck() {
    // 只检查，不执行 —— 执行会替换 exe 并重启，必须由用户显式确认（见 doc §4 R1）
    return {
      text: "内置的 magpie 可以自更新，但更新会重启进程、中断正在进行的对话。"
        + "本 App 不自动执行更新；如需更新，请在工作区里手动触发（后续版本提供）。",
      data: { currentVersion: state.magpieVersion, autoUpdate: false },
    };
  }

  try {
    await sdk.tools.register({
      name: "magpie",
      description:
        "Magpie：操作本机 magpie（多 agent 模型统一管理器）的工具（一个 App 一个同名工具，action 选动作）。" +
        "status=托管状态/端口/网关健康状况；models=列出 magpie 当前提供的全部模型（含图片/视频/语音合成/语音识别四类媒体模型）；" +
        "quotas=各订阅的额度余量；agents=按来源分组看可用模型；use=（预留，切模型请在 Magpie 工作区操作）；" +
        "start/stop=手动起停托管的 magpie；hidden=查看或设置在工作区里隐藏哪些功能（传 hidden 数组，如 [\"library\",\"sessions\",\"routing\"]）；" +
        "theme=查看或设置卡片配色（传 theme：\"auto\" 跟随 Hana 当前主题，或指定 Hana 主题名如 midnight、warm-paper、coral）；" +
        "update-check=查询更新情况（本 App 不自动更新 magpie，更新会中断对话）。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ACTIONS,
            description: "动作：status / models / quotas / agents / use / start / stop / hidden / theme / update-check",
          },
          hidden: {
            type: "array",
            items: { type: "string" },
            description: "hidden 动作用：要隐藏的顶部页签 view id 数组（如 agents、providers、routing、plugins、usage、sessions、library、gateway，以及插件页签的 data-view key，也支持 settings-otel 等设置子页 id）",
          },
          theme: {
            type: "string",
            description: "theme 动作用：auto（跟随 Hana）或 Hana 主题名（warm-paper/new-warm-paper/midnight/midnight-contrast/high-contrast/grass-aroma/contemplation/absolutely/delve/deep-think/coral）",
          },
        },
      },
      sessionPermission: { readOnly: false },
      execute: async (input) => {
        const args = input && typeof input === "object" ? input : {};
        const action = String(args.action || "status").trim();
        try {
          let out;
          switch (action) {
            case "status": out = await actStatus(); break;
            case "models": out = await actModels(); break;
            case "quotas": out = await actQuotas(); break;
            case "agents": out = await actAgents(); break;
            case "use": out = { text: "请在 Magpie 工作区里选择模型（或使用 magpie 自身的 CLI）。", data: {} }; break;
            case "start": out = await actStartDeferred(); break;
            case "stop": out = await actStop(); break;
            case "hidden": out = await actHidden(args); break;
            case "update-check": out = await actUpdateCheck(); break;
            default: throw new Error(`未知 action：${action}`);
          }
          return { content: [{ type: "text", text: out.text }], structuredContent: out.data };
        } catch (e) {
          const m = msgOf(e);
          return {
            isError: true,
            content: [{ type: "text", text: `magpie ${action} 失败：${m}` }],
          };
        }
      },
    });
    log("工具 magpie 已注册");
  } catch (e) {
    err(`注册工具失败：${msgOf(e)}`);
  }

  // ── 路由（卡片页面用）──────────────────────────────────────────────────────
  try {
    await sdk.routes.register((app) => {
      app.get("/magpie-hana/status", async (c) => {
        try {
          const up = await gatewayUp();
          // 上游端口/pid 以代理的实时值为准：启动时记的那份在自更新重起后会过期，
          // 而运行状态页面不该给人看一个过期的端口。代理问不到就退回本地那份。
          let live = null;
          try { if (state.proxyPort) live = await proxyJson("/_hana/status"); } catch { /* 忽略 */ }
          // 插件运行时也报一下：bun 不在时第一次装插件会先去下 90MB，
          // 而国内网络下得靠「国内镜像」开关，这两件都该在运行状态里看得见。
          let plug = null;
          try { plug = await proxyJson("/api/plugins"); } catch { /* 忽略 */ }
          return c.json({
            ok: true, app: { id: APP_ID, version: APP_VERSION },
            phase: state.phase, proxyPort: state.proxyPort,
            view: live?.view || readSavedView() || "",
            upstreamPort: live?.upstreamPort || state.upstreamPort,
            magpiePid: live?.magpiePid || state.magpiePid, magpieVersion: state.magpieVersion,
            lastError: state.lastError, hidden: state.hidden, theme: state.themeChoice,
            gateway: up ? { ok: true, version: up.version, models: up.models } : { ok: false },
            plugins: plug ? {
              bun: !!plug.bun, bunVersion: plug.bunVersion || "",
              mirror: !!plug.mirror, count: (plug.plugins || []).length,
            } : null,
            media: { ok: state.mediaOk, providerId: state.mediaProvider, error: state.mediaError },
            // 本体来源与取本体进度：设置页、卡片等待页都看这一份。
            // path 报的是实际要跑的那一个（指定了就是指定的那个）。
            exe: {
              source: state.exeSource || "",
              path: state.exeSource === "configured" ? state.exeOverride
                : state.exeSource === "discovered" ? state.discoveredPath
                : exePath,
              override: state.exeOverride,
              // 自动发现：路径与版本、是否被叫停、有没有一份发现记录。
              discovered: state.discoveredPath || "",
              version: state.discoveredVersion || "",
              ignoreDiscovered: !!state.ignoreDiscovered,
              hasDiscovered: existsSync(discoveredFile),
            },
            provision: state.provision || null,
            // 平台：设置页用它提醒「本平台未实测」。认不出的平台把原因一并给出。
            platform: PLATFORM ? {
              id: PLATFORM.id, label: PLATFORM.label, arch: PLATFORM.arch,
              asset: PLATFORM.asset, binary: PLATFORM.binary, verified: PLATFORM.verified,
            } : { error: platformError || `${process.platform}/${process.arch}` },
          });
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      app.post("/magpie-hana/start", async (c) => {
        try { await ensureStarted(); return c.json({ ok: true, phase: state.phase, proxyPort: state.proxyPort }); }
        catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      app.post("/magpie-hana/stop", async (c) => {
        try { await stopRuntime(); return c.json({ ok: true, phase: state.phase }); }
        catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      app.post("/magpie-hana/hidden", async (c) => {
        try {
          const body = await c.req.json().catch(() => ({}));
          return c.json(await actHidden({ hidden: body.hidden }));
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      // 顶栏页签清单（内置 + 卡片上报的插件页签 + magpie /api/plugin-pages 里的插件页）。
      // 设置页靠它画开关，插件以后自己加界面也会自动多出来一项。
      app.get("/magpie-hana/nav-tabs", async (c) => {
        let tabs = [];
        try {
          const r = await proxyJson("/_hana/nav-tabs");
          if (Array.isArray(r?.tabs)) tabs = r.tabs.slice();
        } catch { /* 代理没起时退回空表 */ }
        if (!tabs.length) {
          tabs = [
            { view: "agents", label: "Agents" }, { view: "sessions", label: "Sessions" },
            { view: "library", label: "Library" }, { view: "providers", label: "Providers" },
            { view: "routing", label: "Routing" }, { view: "usage", label: "Usage" },
            { view: "gateway", label: "Gateway" }, { view: "plugins", label: "Plugins" },
          ];
        }
        try {
          const pages = await proxyJson("/api/plugin-pages");
          if (Array.isArray(pages)) {
            const known = new Map(tabs.map((t, i) => [t.view, i]));
            for (const p of pages) {
              const view = String(p && p.key || "");
              if (!/^[\w-]{1,80}$/.test(view)) continue;
              const title = (p.titles && (p.titles.zh || p.titles.en)) || p.title || view;
              if (known.has(view)) {
                // DOM 里的标题偶尔还没填上（空串或折叠态），用官方标题补上
                const idx = known.get(view);
                if (!tabs[idx].label || tabs[idx].label === view) tabs[idx] = { ...tabs[idx], label: title, plugin: true };
                continue;
              }
              tabs.push({ view, label: title, plugin: true });
              known.set(view, tabs.length - 1);
            }
          }
        } catch { /* 忽略 */ }
        return c.json({ ok: true, tabs, hidden: state.hidden });
      });

      app.post("/magpie-hana/theme", async (c) => {
        try {
          const body = await c.req.json().catch(() => ({}));
          return c.json(await actTheme({ theme: body.theme }));
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      // 本体来源：path 空串 = 改回默认（数据目录里那份）。
      app.post("/magpie-hana/exe", async (c) => {
        try {
          const body = await c.req.json().catch(() => ({}));
          return c.json(await actSetExe({ path: body.path }));
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 400); }
      });

      // 自动发现的本机 magpie 要不要用。body: { ignore: true|false }
      app.post("/magpie-hana/exe-discovered", async (c) => {
        try {
          const body = await c.req.json().catch(() => ({}));
          return c.json(await actSetDiscovered({ ignore: body.ignore }));
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 400); }
      });

      // 手动触发一次「找本机装没装 magpie」。找到就解掉之前的叫停、清掉手填路径，
      // 并重启一次 runtime（下次 resolveExe 会选到 discovered）。没找到就回 found:null。
      app.post("/magpie-hana/discover", async (c) => {
        try {
          if (!state.proxyPort) await ensureStarted();
          const r = await proxyJson("/_hana/discover", { method: "POST", body: "{}" });
          const found = r && r.found ? r.found : null;
          if (!found) return c.json({ ok: true, found: null });
          const prevSource = state.exeSource;
          const prevPath = state.discoveredPath;
          state.ignoreDiscovered = false;
          state.exeOverride = "";
          state.discoveredPath = found.path;
          state.discoveredVersion = found.version || "";
          saveUi();
          const willRestart = prevSource !== "discovered" || prevPath !== found.path;
          if (willRestart) {
            await stopRuntime();
            fire(ensureStarted());
          }
          return c.json({ ok: true, found, restarted: willRestart });
        } catch (e) { return c.json({ ok: false, error: msgOf(e) }, 500); }
      });

      app.get("/magpie-hana/theme", (c) => c.json({
        ok: true, theme: state.themeChoice, appearance: state.themeAttr,
      }));

      // ── 更新说明 ──────────────────────────────────────────────────
      // GET：给界面一份快照。force=1 强制去 GitHub 取一次；cached=1 只交手里那份，
      // 一次网络都不出（「查看更新说明」走这条，所以它永远是上次检查的结果）。
      app.get("/magpie-hana/update-check", async (c) => {
        try {
          if (queryOf(c, "cached") === "1") return c.json({ ok: true, update: updateCheck.snapshot() });
          const update = await updateCheck.check({ force: queryOf(c, "force") === "1" });
          return c.json({ ok: true, update });
        } catch (e) {
          err(`GET /magpie-hana/update-check 失败：${msgOf(e)}`);
          return c.json({ ok: false, error: msgOf(e) }, 503);
        }
      });

      // POST：「我已知晓」与「先不看」都走这里。后者只记在插件进程内存里，App 一重启就忘。
      // 另外两个动作是设置页那两格：更新提示开关、自动检查的间隔（分钟）。
      app.post("/magpie-hana/update-check", async (c) => {
        let body = {};
        try {
          body = await c.req.json();
        } catch { return c.json({ ok: false, error: "请求体必须是 JSON" }, 400); }
        const action = String(body?.action || "");
        let update;
        try {
          if (action === "ack" || action === "later") {
            update = updateCheck.dismiss(body.version, action === "ack" ? "read" : "later");
          } else if (action === "toggle") {
            update = updateCheck.setEnabled(body.enabled !== false);
          } else if (action === "interval") {
            update = updateCheck.setIntervalMinutes(body.minutes);
          } else {
            return c.json({ ok: false, error: "action 只认 ack / later / toggle / interval" }, 400);
          }
        } catch (e) {
          // 间隔非法是这里唯一的预料内错误：setIntervalMinutes 带着自己的文案抛。
          return c.json({ ok: false, error: msgOf(e) }, 400);
        }
        return c.json({ ok: true, update });
      });

      app.get("/magpie-hana/health", (c) => c.json({ ok: true, app: { id: APP_ID, version: APP_VERSION } }));
    });
    log("路由已注册");
  } catch (e) {
    err(`注册路由失败：${msgOf(e)}`);
  }

  // 开场先看一眼有没有新版：异步、失败不吵。它有检查间隔节流（默认 6 小时），不会
  // 每次启动都去 GitHub；这样打开设置页或卡片时，版本号与「有新版本」标记已经在了。
  fire((async () => {
    await sleep(3000);
    try { await updateCheck.check(); } catch (e) { warn(`开场检查更新失败：${msgOf(e)}`); }
  })());

  // ── 媒体供应商（app/media.provide）─────────────────────────────────────────
  // 把 magpie 网关接成 Hana 的媒体提供方：装完就在「多媒体」里出现一个叫 magpie 的
  // 供应商，四条通道（生图 / 生视频 / 语音合成 / 语音识别）的模型表跟着网关走。
  // 注册本身不需要 magpie 在跑（刷模型表时才去问网关）。具体见 media/provider.mjs。
  try {
    const { registerMagpieMedia } = await import("./media/provider.mjs");
    // proxyBase 传一个取值函数：注册发生在 apply 里，那时代理还没起、端口还是 0。
    // 真正出图时代理已经就绪，那时再读。
    const media = await registerMagpieMedia(sdk, {
      log,
      warn,
      proxyBase: () => (state.proxyPort ? `http://127.0.0.1:${state.proxyPort}` : ""),
    });
    state.mediaProvider = media.providerId;
    state.mediaOk = true;
    log(`媒体供应商已注册：provider=${media.providerId} adapters=${(media.adapterIds || []).join(", ")}`);
  } catch (e) {
    state.mediaOk = false;
    state.mediaError = msgOf(e);
    err(`媒体供应商注册失败：${msgOf(e)}`
      + "（若是权限没给：设置 → 应用 → 应用能力 里打开 app/media.provide 后重载）");
  }

  // ── 启动 ──────────────────────────────────────────────────────────────────
  // 不阻塞 apply：先返回，让 App 尽快 ready；启动在后台推进。
  fire((async () => {
    try {
      await ensureStarted();
      log("magpie 托管就绪");
    } catch (e) {
      err(`初始启动失败：${msgOf(e)}`);
    }
  })());

  log("apply 完成");
});
