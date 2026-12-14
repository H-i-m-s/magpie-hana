// runtime/platform.mjs —「magpie 本体」在各平台上的全部差异
// ─────────────────────────────────────────────────────────────────────────────
// 为什么单独一份：获取（资产名、落进 bin/ 的文件名、可执行位）与启动（spawn 选项）
// 这两段原来都是 Windows 的形状。加一个平台就加一条记录，不在任何地方写
// `if (process.platform === …)`——那种分支最后总会漂成两套互不相干的逻辑。
//
// 事实来源：
//   - 资产名取自 https://usemagpie.ai/api/latest 的 assets 键（0.1.6462 实测存在）
//   - macOS 用 CLI 构建而不是 dmg/zip：图形产物是 .app bundle，对「无窗口、只跑
//     web」是多余的；install.sh 里 --tui 的原文是
//     "the terminal build (TUI, web UI and CLI)"，web UI 就在里面
//   - Linux 图形版要 GTK3 + WebKitGTK 4.1，CLI 构建没有这层依赖
//
// 验证状态：win32 已在真机跑通；darwin / linux 只是照文档接好，**未实测**。
// 去 Mac 上要盯的三件事（任何一条不成立就要改这里和 proxy 的解析）：
//   1) `magpie web --addr 127.0.0.1:0 --no-open` 是否同样打印
//      `magpie web on http://127.0.0.1:<port>/?k=<key>`（整条就绪判定挂在这行上）
//   2) exe 旁的 data/ 是否同样被当成便携目录（「不碰用户 ~/.config/magpie」靠它）
//   3) MAGPIE_WEB_KEY 这个环境变量名在 CLI 构建里是否一致

const TABLE = {
  win32: {
    label: "Windows",
    asset: (arch) => `magpie-windows-${arch}.exe`,
    binary: "magpie.exe",
    // Windows 不看可执行位
    executable: false,
    // 只验过 amd64：arm64 的资产名从上游文档来，本机没跑过
    verified: (arch) => arch === "amd64",
    spawnOptions: { windowsHide: true },
  },
  darwin: {
    label: "macOS",
    asset: (arch) => `magpie-cli-darwin-${arch}`,
    binary: "magpie",
    executable: true,
    spawnOptions: {},
    verified: false,
  },
  linux: {
    label: "Linux",
    asset: (arch) => `magpie-linux-${arch}`,
    binary: "magpie",
    executable: true,
    spawnOptions: {},
    verified: false,
  },
};

/** 把 Node 的 arch 归一成上游资产名里那两种。认不出就返回空串。 */
export function archFor(raw = process.arch) {
  if (raw === "x64" || raw === "amd64") return "amd64";
  if (raw === "arm64") return "arm64";
  return "";
}

/**
 * 当前平台（或指定平台）的本体描述。
 * 返回 { id, label, arch, asset, binary, executable, spawnOptions, verified, webArgs }。
 * 认不出的平台直接抛，并在 message 里给清支持的范围——静默回退成 Windows 形状
 * 只会在 macOS 上 spawn 一个不存在的 magpie.exe。
 */
export function platformInfo({ platform = process.platform, arch = process.arch } = {}) {
  const row = TABLE[platform];
  if (!row) {
    throw new Error(`magpie 没有 ${platform} 的原生产物（支持：${Object.keys(TABLE).join(", ")}）`);
  }
  const a = archFor(arch);
  if (!a) {
    throw new Error(`magpie 没有 ${platform}/${arch} 的产物（只有 amd64 与 arm64）`);
  }
  return {
    id: platform,
    label: row.label,
    arch: a,
    // 上游资产名。同时也是 vendor/ 里那个手工投放点的文件名。
    asset: row.asset(a),
    // 落到 app-data/bin/ 里的文件名。
    binary: row.binary,
    executable: row.executable,
    spawnOptions: row.spawnOptions,
    verified: typeof row.verified === "function" ? row.verified(a) : !!row.verified,
    // web 子命令三平台一致：同一份 Go CLI，只是构建标签不同。
    webArgs: (addr) => ["web", "--addr", addr, "--no-open"],
  };
}

/** 支持哪些平台（给错误文案与设置页用）。 */
export const SUPPORTED_PLATFORMS = Object.keys(TABLE);
