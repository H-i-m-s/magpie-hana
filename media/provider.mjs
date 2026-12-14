// media/provider.mjs — magpie 媒体供应商（ctx.media / app/media.provide）
// ─────────────────────────────────────────────────────────────────────────────
// 把 magpie 网关的四条通道接成 Hana 的媒体提供方。装完就在「多媒体」里出现
// 一个叫 magpie 的供应商，四个能力各自列出 magpie 当下真能跑的模型：
//
//   POST /v1/images/generations      生图        imageGeneration
//   POST /v1/videos                  生视频      videoGeneration
//   POST /v1/audio/speech            语音合成    speechGeneration
//   POST /v1/audio/transcriptions    语音识别    speechRecognition
//
// 模型表从哪来：
//   GET <网关>/v1/models?kind=image|video|speech|transcription
//   magpie 的默认模型列表只有对话模型，媒体模型一律靠 kind 过滤才列出来。
//   图片这条另有 X-Magpie-Drawers: 1 的口子（internal/provider/remote_magpie.go
//   的 DrawersHeader），两种写法结果一致，这里图片沿用 Drawers 头、其余用 kind。
//
// 为什么不需要密钥：
//   magpie 的网关只监听回环且接受任何 token（internal/gateway/gateway.go
//   里 Token 就是字面量 "magpie"），Authorization 只决定这次生成记在谁名下。
//   我们报 magpie-hanako，于是用量记在 OpenHanako 头上。
//
// 为什么 submit 一定要点名 model：
//   magpie 的套餐通道只在模型被点名时才用（internal/gateway/draw.go 的
//   AutoDrawer 显式跳过 WorkBuddy）。所以这里宁可报错也不替它挑。
//
// 为什么出图、出片、出音与转写都交给自己的代理进程跑（runtime/proxy.mjs）：
//   magpie 把成品以 URL 交回来（各家 CDN 上带签名的链接），而 App 的
//   ctx.network.fetch 只放行清单 network.allowedHosts 里列过的主机；把各家 CDN
//   写进清单等于白名单跟着厂商变，每加一个还要用户重审一次。本 App 本来就申请了
//   一个 network: external 的 runtime（magpie 的父进程，整棵树连着外网），让那个
//   进程跑完网关与下载、把文件落到成品目录、只回文件名，这里就只跟 127.0.0.1 说话。
//   转写还有个附加理由：multipart 与「读会话附件」在 App 进程里都不成立（那个进程
//   带 --permission 起，--allow-fs-read 只放了 apps/<id>、app-data/<id>、locales）。

import { isAbsolute, join } from "node:path";

export const GATEWAY_BASE = "http://127.0.0.1:3425";
export const PROVIDER_ID = "magpie-hana";

export const PROTOCOL_IMAGE = "magpie-hana-images";
export const PROTOCOL_VIDEO = "magpie-hana-video";
export const PROTOCOL_SPEECH = "magpie-hana-speech";
export const PROTOCOL_ASR = "magpie-hana-asr";

// 老名字：早期只有生图一条通道时对外用的就是这两个 id。
export const PROTOCOL_ID = PROTOCOL_IMAGE;
export const ADAPTER_ID = PROTOCOL_IMAGE;

const DRAW_TIMEOUT_MS = 295_000;
const VIDEO_SUBMIT_TIMEOUT_MS = 120_000;
const VIDEO_POLL_TIMEOUT_MS = 30_000;
const SPEECH_TIMEOUT_MS = 180_000;
const TRANSCRIBE_TIMEOUT_MS = 300_000;
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_REFS = 4;
// magpie 不对外声明音色目录，又不能让界面上的音色下拉是空的（空就选不下去）。
// 给一个占位项，提交时把它当成「不指定」——不把占位 id 发给 magpie，用它自己的默认音色。
const DEFAULT_VOICE_ID = "__magpie_default__";

const jobs = new Map();               // taskId -> { status, files, failReason, createdAt }

const pick = (...vals) => {
  for (const v of vals) if (v !== undefined && v !== null && v !== "") return v;
  return "";
};

function sweepJobs() {
  const now = Date.now();
  for (const [k, v] of jobs) if (now - (v.createdAt || 0) > JOB_TTL_MS) jobs.delete(k);
}

function newTaskId(kind) {
  return `magpie-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 参考图：caller 给的是会话里的文件引用，宿主已经解析成本地绝对路径。
 *  这里只把它归成「本地路径」或「现成 URL」，**不读盘**：真正的读取与 base64 化
 *  在代理进程里做（runtime/proxy.mjs 的 runDraw / startVideo）。 */
function referenceEntries(params) {
  const raw = [
    ...(Array.isArray(params.referenceImages) ? params.referenceImages : []),
    ...(params.image ? [params.image] : []),
    ...(Array.isArray(params.images) ? params.images : []),
  ];
  return raw.filter((x) => x !== undefined && x !== null && x !== "");
}

function pathOfReference(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    return String(item.path || item.filePath || item.localPath || item.absolutePath || "");
  }
  return "";
}

function referenceOf(item) {
  const asPath = pathOfReference(item);
  if (asPath) {
    if (/^(https?:|data:)/i.test(asPath)) return { url: asPath };
    if (!isAbsolute(asPath)) throw new Error(`参考图不是绝对路径：${asPath}`);
    return { path: asPath };
  }
  const url = item && typeof item === "object" ? String(item.url || "") : "";
  if (/^(https?:|data:)/i.test(url)) return { url };
  throw new Error(`认不出这张参考图：${JSON.stringify(item).slice(0, 160)}`);
}

export function createMagpieMediaProvider({ fetchImpl, proxyBase, log = () => {}, warn = () => {} }) {
  if (typeof fetchImpl !== "function") throw new Error("createMagpieMediaProvider 需要 fetchImpl");
  if (typeof proxyBase !== "function") throw new Error("createMagpieMediaProvider 需要 proxyBase（本 App 代理进程的地址）");
  const proxyUrl = (p) => {
    const base = String(proxyBase() || "").replace(/\/+$/, "");
    if (!base) throw new Error("本 App 的代理进程还没就绪（没有端口），稍后再试");
    return base + p;
  };

  async function proxyJson(path, body, timeoutMs) {
    const res = await fetchImpl(proxyUrl(path), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body || {}),
      timeoutMs,
      maxResponseBytes: 1024 * 1024,
    });
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch { throw new Error(`代理的回包不是 JSON：${String(text).slice(0, 200)}`); }
    if (!res.ok || !j || j.ok === false) throw new Error((j && j.error) || `代理回了 HTTP ${res.status}`);
    return j;
  }

  // ── 模型表 ────────────────────────────────────────────────────────────────

  async function listModels(query, extraHeaders) {
    const res = await fetchImpl(`${GATEWAY_BASE}/v1/models${query}`, {
      headers: { accept: "application/json", ...(extraHeaders || {}) },
      timeoutMs: 15_000,
      maxResponseBytes: 2 * 1024 * 1024,
      cacheTtlMs: 20_000,
    });
    if (!res.ok) throw new Error(`magpie 网关回了 ${res.status}（${GATEWAY_BASE}/v1/models${query}）`);
    const j = JSON.parse(await res.text());
    return Array.isArray(j && j.data) ? j.data : [];
  }

  const listDrawers = async () => {
    const list = await listModels("", { "X-Magpie-Drawers": "1" });
    return list.filter((m) => String((m && m.kind) || "") === "image");
  };
  const listVideos = () => listModels("?kind=video");
  const listSpeech = () => listModels("?kind=speech");
  const listTranscriptions = () => listModels("?kind=transcription");

  const label = (m, fallbackPrefix) => String(m.display_name || m.magpie_label || m.id || fallbackPrefix);

  function toImageModels(drawers) {
    return drawers.map((m) => {
      const accepts = Array.isArray(m && m.modalities && m.modalities.input)
        ? m.modalities.input.includes("image")
        : false;
      return {
        id: String(m.id),
        displayName: label(m, "magpie 图片"),
        protocolId: PROTOCOL_IMAGE,
        inputs: accepts ? ["text", "image"] : ["text"],
        outputs: ["image"],
        supportsAsync: true,
      };
    });
  }

  function toVideoModels(videos) {
    return videos.map((m) => {
      const input = Array.isArray(m && m.modalities && m.modalities.input) ? m.modalities.input : ["text"];
      const accepts = input.includes("image");
      return {
        id: String(m.id),
        displayName: label(m, "magpie 视频"),
        protocolId: PROTOCOL_VIDEO,
        inputs: accepts ? ["text", "image"] : ["text"],
        outputs: ["video"],
        supportsAsync: true,
      };
    });
  }

  function toSpeechModels(speeches) {
    return speeches.map((m) => ({
      id: String(m.id),
      displayName: label(m, "magpie 语音"),
      protocolId: PROTOCOL_SPEECH,
      inputs: ["text"],
      outputs: ["audio"],
      supportsAsync: true,
      // 音色：magpie 没有音色目录，这里只给一个「厂商默认音色」占位。
      // 界面拿它当默认值就不会卡在「必须选一个音色」那一步。
      voices: [{ id: DEFAULT_VOICE_ID, displayName: "厂商默认音色" }],
      defaultVoiceId: DEFAULT_VOICE_ID,
      // 模式：界面的参数表单是按 modes 建的，没有 modes 就没有表单。
      // magpie 这条通道固定回 wav，所以格式只留 wav；speed 不透传（网关不保证认）。
      modes: [{
        id: "text2speech",
        label: "文本转语音",
        parameterSchema: {
          type: "object",
          properties: {
            voice: { type: "string" },
            format: { type: "string", enum: ["wav"], default: "wav" },
          },
        },
        defaults: { format: "wav" },
      }],
    }));
  }

  function toAsrModels(transcriptions) {
    return transcriptions.map((m) => ({
      id: String(m.id),
      displayName: label(m, "magpie 转写"),
      protocolId: PROTOCOL_ASR,
      inputs: ["audio"],
      outputs: ["text"],
    }));
  }

  // ── 运行时能力来源：四组模型表 ────────────────────────────────────────────
  // 宿主会调 refresh()，要求回 { media: { <组>: { models } } }。
  // 四路各自独立取：一路挂了不影响另外三路，全挂才报错。
  const source = {
    async refresh() {
      const settled = await Promise.allSettled([listDrawers(), listVideos(), listSpeech(), listTranscriptions()]);
      const reasons = [];
      const group = (i, toModels, key) => {
        const s = settled[i];
        if (s.status !== "fulfilled") {
          reasons.push(`${key}：${(s.reason && s.reason.message) || s.reason}`);
          return null;
        }
        const models = toModels(s.value);
        if (!models.length) return null;
        return { defaultModelId: models[0].id, models };
      };

      const images = group(0, toImageModels, "生图");
      const videos = group(1, toVideoModels, "生视频");
      const speeches = group(2, toSpeechModels, "语音合成");
      const transcriptions = group(3, toAsrModels, "语音识别");

      const media = {};
      if (images) media.imageGeneration = images;
      if (videos) media.videoGeneration = videos;
      if (speeches) media.speechGeneration = speeches;
      if (transcriptions) media.speechRecognition = transcriptions;

      if (!Object.keys(media).length) {
        throw new Error(
          `magpie 现在没有可用的媒体模型（${GATEWAY_BASE}）`
          + (reasons.length ? `：${reasons.join("；")}` : "")
          + "。去 magpie 里签一个有对应能力的供应商。");
      }
      if (reasons.length) warn(`模型表有一部分没取到：${reasons.join("；")}`);

      return {
        media,
        fingerprint: {
          gateway: GATEWAY_BASE,
          images: images ? images.models.map((m) => m.id).join(",") : "",
          videos: videos ? videos.models.map((m) => m.id).join(",") : "",
          speech: speeches ? speeches.models.map((m) => m.id).join(",") : "",
          asr: transcriptions ? transcriptions.models.map((m) => m.id).join(",") : "",
        },
      };
    },
  };

  async function checkGateway() {
    try {
      const res = await fetchImpl(`${GATEWAY_BASE}/`, { timeoutMs: 4_000, maxResponseBytes: 65_536 });
      if (!res.ok) return { ok: false, code: "magpie_gateway", message: `magpie 网关回了 ${res.status}` };
      return { ok: true };
    } catch (e) {
      return {
        ok: false,
        code: "magpie_down",
        message: `连不上 magpie 网关（${GATEWAY_BASE}）：magpie 没在跑，或本插件还没起来。${e && e.message ? ` ${e.message}` : ""}`,
      };
    }
  }

  // ── 生图适配器 ────────────────────────────────────────────────────────────
  async function runDrawJob(taskId, body, ctx) {
    try {
      const dataDir = String((ctx && ctx.dataDir) || "");
      const payload = {
        ...body,
        outDir: String((ctx && ctx.generatedDir) || ""),
        tmpDir: dataDir ? join(dataDir, "tmp", "draw-" + taskId) : "",
      };
      const j = await proxyJson("/_hana/draw", payload, DRAW_TIMEOUT_MS);
      const files = Array.isArray(j.files) ? j.files : [];
      if (!files.length) throw new Error("代理说成功了但没给出文件");
      jobs.set(taskId, { status: "success", files, createdAt: Date.now() });
      log(`生图完成：${body.model} → ${files.join(", ")}${j.ms ? `（${(j.ms / 1000).toFixed(1)}s）` : ""}`);
    } catch (e) {
      const message = e && e.message ? String(e.message) : String(e);
      jobs.set(taskId, { status: "failed", failReason: message, createdAt: Date.now() });
      warn(`生图失败：${message}`);
    }
  }

  const imageAdapter = {
    id: PROTOCOL_IMAGE,
    protocolId: PROTOCOL_IMAGE,
    name: "magpie Images",
    displayName: "magpie Images",
    types: ["image"],
    // 只声明我们真的能兑现的：参考图最多 4 张（magpie 一次最多 4 张图）。
    // 比例/分辨率不声明：magpie 那边由厂商定，声明了反而会给出兑现不了的选项。
    capabilities: { referenceImages: { min: 0, max: MAX_REFS } },

    async checkAuth() { return checkGateway(); },

    async submit(params = {}, ctx = {}) {
      sweepJobs();
      const prompt = String(pick(params.prompt) || "").trim();
      if (!prompt) throw new Error("生图需要 prompt");
      const model = String(pick(params.modelId, params.model) || "").trim();
      if (!model) {
        throw new Error(
          "没点名模型：magpie 的套餐通道只在模型被点名时才用。"
          + "请在生成时指定模型（providerId=magpie-hana）。");
      }
      const resolved = params.resolvedParameters && typeof params.resolvedParameters === "object"
        ? params.resolvedParameters
        : {};
      const options = params.options && typeof params.options === "object" ? params.options : {};

      const n = Number(pick(params.n, params.count, options.n, options.count, resolved.n, 1)) || 1;
      const size = String(pick(params.size, options.size, resolved.size) || "");
      const quality = String(pick(params.quality, options.quality, resolved.quality) || "");
      const background = String(pick(options.background, resolved.background) || "");
      const format = String(pick(params.output_format, options.output_format, resolved.output_format) || "");
      const ratio = String(pick(params.ratio, options.ratio, resolved.ratio) || "");
      const resolution = String(pick(params.resolution, options.resolution, resolved.resolution) || "");
      if ((ratio || resolution) && !size) {
        warn(`magpie 通道不认 ratio=${ratio || "-"} / resolution=${resolution || "-"}，这次按厂商默认出图`);
      }

      const refs = referenceEntries(params);
      if (refs.length > MAX_REFS) throw new Error(`参考图最多 ${MAX_REFS} 张，给了 ${refs.length} 张`);
      const references = refs.map(referenceOf);

      const body = { model, prompt, n };
      if (size) body.size = size;
      if (quality) body.quality = quality;
      if (background) body.background = background;
      if (format) body.output_format = format;
      if (references.length) body.references = references;

      const taskId = newTaskId("image");
      jobs.set(taskId, { status: "pending", createdAt: Date.now() });
      log(`生图提交：${model}（n=${n}${size ? `, size=${size}` : ""}${references.length ? `, 参考图 ${references.length}` : ""}）`);
      void runDrawJob(taskId, body, ctx);
      return { taskId };
    },

    async query(taskId) {
      sweepJobs();
      const job = jobs.get(String(taskId || ""));
      if (!job) {
        return {
          status: "failed",
          failReason: `找不到这次生成（${taskId}）：本插件可能重启过。重新生成一次即可。`,
          error: { code: "MAGPIE_NO_TASK", message: `找不到这次生成（${taskId}）：本插件可能重启过。` },
        };
      }
      if (job.status === "pending") return { status: "pending" };
      if (job.status === "success") return { status: "success", files: job.files };
      return {
        status: "failed",
        failReason: job.failReason,
        error: { code: "MAGPIE_DRAW_FAILED", message: job.failReason },
      };
    },
  };

  // ── 生视频适配器 ──────────────────────────────────────────────────────────
  // magpie 的视频是异步任务（/v1/videos 拿 id，GET /v1/videos/{id} 查，
  // 完成后 GET .../content 取 mp4）。这一段整段在代理进程里跑，这里只转发
  // 提交与轮询，代理那边完成时把成品落进 generatedDir。
  const videoAdapter = {
    id: PROTOCOL_VIDEO,
    protocolId: PROTOCOL_VIDEO,
    name: "magpie Video",
    displayName: "magpie Video",
    types: ["video"],
    capabilities: { referenceImages: { min: 0, max: 1 } },

    async checkAuth() { return checkGateway(); },

    async submit(params = {}, ctx = {}) {
      const prompt = String(pick(params.prompt) || "").trim();
      if (!prompt) throw new Error("生视频需要 prompt");
      const model = String(pick(params.modelId, params.model) || "").trim();
      if (!model) {
        throw new Error("没点名模型：请在生成时指定模型（providerId=magpie-hana）。");
      }
      const resolved = params.resolvedParameters && typeof params.resolvedParameters === "object"
        ? params.resolvedParameters
        : {};
      const options = params.options && typeof params.options === "object" ? params.options : {};
      const size = String(pick(params.size, options.size, resolved.size) || "");
      const seconds = pick(params.seconds, params.duration, options.seconds, options.duration, resolved.seconds, "");

      const refs = referenceEntries(params).slice(0, 1);
      const references = refs.map(referenceOf);
      const dataDir = String((ctx && ctx.dataDir) || "");

      const payload = {
        model,
        prompt,
        outDir: String((ctx && ctx.generatedDir) || ""),
        tmpDir: dataDir ? join(dataDir, "tmp", "video-" + Date.now().toString(36)) : "",
      };
      if (size) payload.size = size;
      if (seconds !== "") payload.seconds = seconds;
      if (references.length) payload.references = references;

      log(`生视频提交：${model}（${seconds ? `${seconds}s` : "默认时长"}${size ? `, ${size}` : ""}${references.length ? ", 带参考图" : ""}）`);
      const j = await proxyJson("/_hana/video", payload, VIDEO_SUBMIT_TIMEOUT_MS);
      if (!j.taskId) throw new Error("代理接了视频任务但没给 taskId");
      return { taskId: String(j.taskId) };
    },

    async query(taskId) {
      const id = encodeURIComponent(String(taskId || ""));
      const res = await fetchImpl(proxyUrl(`/_hana/video?taskId=${id}`), {
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: VIDEO_POLL_TIMEOUT_MS,
        maxResponseBytes: 1024 * 1024,
        cacheTtlMs: 0,
      });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { return { status: "pending" }; }
      const status = String((j && j.status) || "");
      if (status === "success") {
        const files = Array.isArray(j.files) ? j.files : [];
        if (!files.length) {
          return { status: "failed", failReason: "代理说成功了但没给出文件", error: { code: "MAGPIE_VIDEO_EMPTY", message: "代理说成功了但没给出文件" } };
        }
        log(`生视频完成：${files.join(", ")}`);
        return { status: "success", files };
      }
      if (status === "failed") {
        const message = String((j && j.error) || "magpie 那边这次视频生成失败了");
        return { status: "failed", failReason: message, error: { code: "MAGPIE_VIDEO_FAILED", message } };
      }
      return { status: "pending" };
    },
  };

  // ── 语音合成适配器 ────────────────────────────────────────────────────────
  // 宿主把「哪段字、哪个模型、哪个音色」交过来，这边交给代理进程去合成与落盘，
  // 和生图一样用 taskId + query 的形状（合成可能要十几秒，不能堵住宿主的一次 RPC）。
  async function runSpeechJob(taskId, body, ctx) {
    try {
      const dataDir = String((ctx && ctx.dataDir) || "");
      const payload = {
        ...body,
        outDir: String((ctx && ctx.generatedDir) || ""),
        tmpDir: dataDir ? join(dataDir, "tmp", "speech-" + taskId) : "",
      };
      const j = await proxyJson("/_hana/speech", payload, SPEECH_TIMEOUT_MS);
      const files = Array.isArray(j.files) ? j.files : [];
      if (!files.length) throw new Error("代理说成功了但没给出音频文件");
      jobs.set(taskId, { status: "success", files, createdAt: Date.now() });
      log(`语音合成完成：${body.model} → ${files.join(", ")}`);
    } catch (e) {
      const message = e && e.message ? String(e.message) : String(e);
      jobs.set(taskId, { status: "failed", failReason: message, createdAt: Date.now() });
      warn(`语音合成失败：${message}`);
    }
  }

  const speechAdapter = {
    id: PROTOCOL_SPEECH,
    protocolId: PROTOCOL_SPEECH,
    name: "magpie Speech",
    displayName: "magpie Speech",
    types: ["speech"],

    async checkAuth() { return checkGateway(); },

    async submit(params = {}, ctx = {}) {
      sweepJobs();
      // 宿主可能一段一段地提交（texts 会拆成多次调用），也可能直接给 text。
      const text = String(pick(params.text, params.prompt, params.input) || "").trim();
      if (!text) throw new Error("语音合成需要 text（要读出来的那段字）");
      const model = String(pick(params.modelId, params.model) || "").trim();
      if (!model) throw new Error("没点名模型：语音合成要在模型列表里选一个（providerId=magpie-hana）。");
      const voice = String(pick(params.voice, params.voiceId) || "").trim();
      const speed = params.speed;

      const body = { model, text };
      // 占位音色不往网关发：发了会被当成一个不存在的音色 id。
      if (voice && voice !== DEFAULT_VOICE_ID) body.voice = voice;
      if (speed !== "" && speed !== null && speed !== undefined) body.speed = speed;

      const taskId = newTaskId("speech");
      jobs.set(taskId, { status: "pending", createdAt: Date.now() });
      log(`语音合成提交：${model}${voice ? `，音色 ${voice}` : "，默认音色"}，${text.length} 字`);
      void runSpeechJob(taskId, body, ctx);
      return { taskId };
    },

    async query(taskId) {
      sweepJobs();
      const job = jobs.get(String(taskId || ""));
      if (!job) {
        return {
          status: "failed",
          failReason: `找不到这次合成（${taskId}）：本插件可能重启过。重新生成一次即可。`,
          error: { code: "MAGPIE_NO_TASK", message: `找不到这次合成（${taskId}）：本插件可能重启过。` },
        };
      }
      if (job.status === "pending") return { status: "pending" };
      if (job.status === "success") return { status: "success", files: job.files };
      return {
        status: "failed",
        failReason: job.failReason,
        error: { code: "MAGPIE_SPEECH_FAILED", message: job.failReason },
      };
    },
  };

  // ── 语音识别适配器 ────────────────────────────────────────────────────────
  // 宿主会把音频复制进本 App dataDir 的 .asr-staging/<uuid>/audio.<ext>，
  // 只把那个路径交过来。这里把路径转给代理进程去发 multipart。
  const asrAdapter = {
    id: PROTOCOL_ASR,
    protocolId: PROTOCOL_ASR,
    protocolIds: [PROTOCOL_ASR],
    name: "magpie Transcribe",
    displayName: "magpie Transcribe",
    types: ["speechRecognition"],
    // 必需的报名位：宿主的 app-host 只给 hasTranscribe === true 的适配器代理
    // transcribe（见其 MediaRegisterAdapter 处理里的 oMo 判断），不写这个方法就
    // 不会被调，转写永远走不到这里。
    hasTranscribe: true,

    async checkAuth() { return checkGateway(); },

    async transcribe(params = {}) {
      const file = params.file && typeof params.file === "object" ? params.file : {};
      const path = String(file.realPath || file.filePath || params.path || "").trim();
      if (!path) throw new Error("转写需要音频文件路径（宿主没给出本地文件）");
      const modelObj = params.model && typeof params.model === "object" ? params.model : null;
      const model = String(
        (modelObj && (modelObj.id || modelObj.modelId))
        || pick(params.modelId, typeof params.model === "string" ? params.model : "")
        || "",
      ).trim();
      if (!model) throw new Error("转写需要 model：请在语音识别模型里选一个（providerId=magpie-hana）。");
      const language = String(pick(params.language) || "").trim();

      const j = await proxyJson("/_hana/transcribe", { path, model, language }, TRANSCRIBE_TIMEOUT_MS);
      const text = String((j && j.text) || "").trim();
      if (!text) throw new Error("magpie 回了空转写结果");
      log(`转写完成：${model}，${text.length} 字`);
      return {
        text,
        ...(language ? { language } : {}),
        ...(Number.isFinite(Number(j.durationMs)) ? { durationMs: Number(j.durationMs) } : {}),
      };
    },
  };

  return { source, adapters: [imageAdapter, videoAdapter, speechAdapter, asrAdapter] };
}

/** 在 apply 里调一次：把能力来源与四个适配器交给宿主。
 *  注册本身不需要 magpie 在跑（模型表是刷的时候才去问网关）。 */
export async function registerMagpieMedia(sdk, { log = () => {}, warn = () => {}, proxyBase } = {}) {
  const { source, adapters } = createMagpieMediaProvider({
    fetchImpl: (url, init) => sdk.network.fetch(url, init),
    proxyBase,
    log,
    warn,
  });
  await sdk.media.registerCapabilitySource(PROVIDER_ID, source);
  const adapterIds = [];
  for (const adapter of adapters) {
    const r = await sdk.media.registerAdapter(adapter);
    adapterIds.push((r && r.adapterId) || adapter.id);
  }
  return { providerId: PROVIDER_ID, adapterIds };
}
