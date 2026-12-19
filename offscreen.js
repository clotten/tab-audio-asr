/**
 * offscreen.js —— 真正的干活的文件
 *
 * 流水线：
 *   tabCapture 音频流
 *     → MediaRecorder 每 N 秒切一个独立 webm 片段（不设 timeslice，保证每段都能单独解码）
 *     → decodeAudioData 解码 → 混单声道 → 降采样 16k → 编码 WAV
 *     → fetch POST /v1/audio/transcriptions（串行队列 + 失败重试）
 *     → 文本按顺序追加，写进 chrome.storage.local，popup 实时读取
 *
 * 为什么放在 offscreen：Service Worker 里没有 MediaRecorder / Web Audio，而且
 * 30 秒空闲就会被回收；offscreen 文档是有生命周期的扩展页面，能撑住 1 小时的录音。
 */

import { encodeWav, mixToMono, mixToMonoInPlace, resampleBox, TARGET_SAMPLE_RATE } from './lib/wav.js';
import { coveredRanges, isCovered, coveredSeconds, mergeTimeline } from './lib/ranges.js';
import { planFragments, hasAudioTrack } from './lib/fmp4.js';
import { createWavWriter, readAudioFile } from './lib/audiofile.js';
import { looksLikeHallucination } from './lib/hallucination.js';
import { createSileroVad, createSileroGate } from './lib/silero.js';
import { planInterim, stripCommittedOverlap } from './lib/incremental.js';
import { buildDoc } from './lib/docstore.js';
import { normalizeVideoUrl } from './lib/videokey.js';
import {
  TRANSLATE_BATCH,
  chunkTexts,
  buildTranslateMessages,
  parseTranslateReply,
  applyTranslations,
  needsTranslation,
  translationStats
} from './lib/translate.js';
import { shouldRetrySplit, informationUnits, splitInHalf } from './lib/coverage.js';
import { detectSpeechRegions, createStreamingSegmenter } from './lib/vad.js';
import {
  DEFAULT_GLOSSARY_TEXT,
  parseGlossary,
  applyGlossary,
  buildCorrectionMessages,
  parseCorrectionResponse
} from './lib/glossary.js';

const TARGET_RATE = TARGET_SAMPLE_RATE;

/**
 * ⚠️ 关键约束：offscreen 文档里**只有 chrome.runtime**。
 * Chrome 官方文档明确写了"仅向屏幕外文档公开 chrome.runtime Messaging API"，
 * 也就是说这里没有 chrome.storage —— 写了就是 `Cannot read properties of undefined (reading 'local')`。
 * 所以：状态留在内存里，落盘全部通过消息交给 Service Worker。
 */

const DEFAULTS = {
  apiKey: '',
  model: 'Qwen/Qwen3-ASR-1.7B',
  baseUrl: 'https://api.siliconflow.cn/v1',
  segmentSeconds: 20,
  maxChunkMs: 10000,      // 单句上限：超过就在能量最低处切开，保证字幕粒度
  mutePlayback: false,    // 静音录制：捕获声音但不回放到扬声器
  saveAudio: false,       // 同时把音频存成 WAV（收尾后可在弹窗里下载）
  incrementalAsr: true,   // 增量识别：说话过程中先出临时预览（边说边出字）
  interimIntervalMs: 2000,  // 两次预览之间至少隔这么久
  interimMinMs: 1800,       // 这句至少说了这么久才值得预览
  sileroVad: true,        // 用 Silero VAD 判别"这段是不是人声"（拦掉音乐/掌声）
  vadThreshold: 0.25,     // 段平均语音概率低于这个值就丢掉
  correctModel: 'Qwen/Qwen2.5-7B-Instruct', // 事后纠错用的对话模型（实测最快且不乱编）
  // 翻译（生成双语字幕）用**另一套**接口，默认 DeepSeek
  translateBaseUrl: 'https://api.deepseek.com/v1',
  translateApiKey: '',
  translateModel: 'deepseek-flash', // 实测可用；名字不对会自动换备选重试
  translateTarget: '中文',
  glossary: '',           // 空 = 用内置默认术语表
  subtitle: { enabled: true, fontSize: 15 }
};

/** 第一段故意录短一点，让第一句文字尽快出来 */
const FIRST_SEGMENT_SECONDS = 6;

const MIN_SEG_SECONDS = 10;
const MAX_SEG_SECONDS = 600;

/* ---------------------------- 运行时状态 ---------------------------- */

let settings = { ...DEFAULTS };
let state = null;            // 对外发布到 storage 的会话状态
let stream = null;           // 捕获到的标签页音频流
let monitorEl = null;        // 用来把声音放回给用户听的 <audio>（兜底方案）
let monitorCtx = null;       // 用来把声音放回给用户听的 AudioContext（首选方案）
let recorder = null;         // 当前分段的 MediaRecorder
let segTimer = null;
let decodeCtx = null;
let segCounter = 0;
let chunkSeq = 0;            // 第几个录音块（用来让第一块短一点）
let uploadChain = Promise.resolve();

// 实时 PCM 通路（首选）：AudioWorklet 直取采样，边收边切句
let pcmCtx = null;
let pcmNode = null;
let pcmSource = null;
let pcmSink = null;
let segmenter = null;
let segmenterRate = 0;
let pcmOffsetMs = 0;
let pcmBlocks = 0;
let silentRunMs = 0;   // 连续静音了多久（用来提示"页面被暂停/静音了"）

// 同时保存音频（可选）
let audioWriter = null;
/** worklet flush 的等待器（停止时用） */
let pcmFlushPromise = null;
let pcmFlushResolve = null;
let audioChain = Promise.resolve();

// 增量识别（边说边出字）：同一时刻只跑一个预览请求
let lastInterimAt = 0;
let interimBusy = false;
let finalsPending = 0; // 队列里还有没传完的定稿时，跳过预览（定稿优先，别抢请求）

// 整段提取的"代次"：每次开始 +1，旧的循环看到号变了就自己退出（取消用）
let ingestToken = 0;

// 增量提交的状态：已提交文本尾巴（去重用）、攒下的碎片、是否已提交过
let interimTail = '';
let interimPending = '';
let interimActive = false;

// Silero VAD（可选）：判别"这段是不是人声"，用来拦掉音乐/掌声被送去识别
let sileroVad = null;
let sileroGate = null;
let sileroStatus = 'idle'; // idle | loading | ready | failed
// 加载期间先把 PCM 存着，加载完补喂进去（片头音乐就在这段里，不能漏）
let pcmBacklog = [];
let pcmBacklogSamples = 0;
const BACKLOG_MAX_SAMPLES = 48000 * 3 * 60; // 最多缓存 3 分钟
let saveTimer = null;
let closeTimer = null;

/* ---------------------------- 小工具 ---------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 给可能永远 pending 的 Promise 加个上限，防止启动流程被卡死 */
function withTimeout(promise, ms) {
  return Promise.race([Promise.resolve(promise).catch(() => {}), sleep(ms)]);
}

function clampSegment(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULTS.segmentSeconds;
  return Math.min(MAX_SEG_SECONDS, Math.max(MIN_SEG_SECONDS, Math.round(n)));
}

/** 给 Service Worker 发消息（offscreen 唯一能用的扩展 API 就是它） */
function notifySw(payload) {
  return chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => null);
}

function saveSoon(delay = 200) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveState().catch(() => {});
  }, delay);
}

async function saveState() {
  if (!state) return;
  const segs = state.segments || [];
  state.pending = segs.filter((s) => s.status === 'uploading').length;
  state.done = segs.filter((s) => s.status === 'done').length;
  state.failed = segs.filter((s) => s.status === 'error').length;
  state.skipped = segs.filter((s) => s.status === 'skipped').length;
  state.transcript = segs
    .filter((s) => s.status === 'done' && s.text)
    .map((s) => s.text)
    .join('\n');
  state.updatedAt = Date.now();
  await notifySw({ type: 'STATE_SET', state });
}

function noteError(message) {
  if (!state) return;
  state.lastError = message;
  saveSoon(0);
}

/* ---------------------------- 开始 ---------------------------- */

/**
 * 把捕获到的音频重新接到扬声器上。
 * 不做这一步，用户看视频时会突然没声音——这是 tabCapture 最容易被忽略的副作用。
 */
async function setupMonitor() {
  if (!stream || !state) return;

  // 静音录制：故意不把声音接回扬声器。tabCapture 已经把音频从扬声器"借走"了，
  // 不回放就等于用户听不到、但音频照样进麦克风——这正是"想静音播放又想要文字"的场景。
  if (settings.mutePlayback) {
    state.mutedPlayback = true;
    return;
  }

  /* 首选：Web Audio 直接把流接到输出设备 */
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    monitorCtx = new Ctx();
    const source = monitorCtx.createMediaStreamSource(stream);
    source.connect(monitorCtx.destination);
    if (monitorCtx.state !== 'running') {
      // 注意：被自动播放策略挡住时 resume() 可能一直 pending，必须限时，不能把启动流程卡死
      await withTimeout(monitorCtx.resume(), 500);
    }
    if (monitorCtx.state === 'running') return;
    // 没跑起来（多见于自动播放策略限制），关掉走兜底
    await monitorCtx.close().catch(() => {});
    monitorCtx = null;
  } catch {
    monitorCtx = null;
  }

  // 兜底：<audio> 元素直接播这个流
  try {
    monitorEl = document.createElement('audio');
    monitorEl.srcObject = stream;
    monitorEl.autoplay = true;
    monitorEl.volume = 1;
    document.body.appendChild(monitorEl);
    await withTimeout(monitorEl.play(), 800);
  } catch (err) {
    // 回放失败只影响"能不能听见"，不影响录制本身
    state.monitorMuted = true;
    state.lastError = `音频回放被拦截（录制不受影响）：${err?.message || err}`;
    saveSoon(0);
  }
}

/* ---------------------------- Silero VAD ---------------------------- */

function vadThreshold() {
  const t = Number(settings.vadThreshold);
  return Number.isFinite(t) && t > 0 && t < 1 ? t : DEFAULTS.vadThreshold;
}

/**
 * 后台加载 Silero，**不阻塞录制**。
 *
 * 之前的写法是 `await withTimeout(initSilero(), 8000)`，两个问题：
 *   1. 15.9MB 的 wasm + 2.2MB 模型首次加载经常超过 8 秒 → 回退成能量 VAD；
 *   2. withTimeout 会把真实报错吞成"超时"，排查时看不到原因。
 * 现在：先开录，加载期间把 PCM 缓存下来，就绪后回填——片头音乐那段也不会漏。
 */
function startSileroLoad() {
  if (!state) return;

  if (settings.sileroVad === false) {
    sileroStatus = 'failed';
    state.diag.vad = 'energy';
    state.diag.vadError = '已关闭';
    return;
  }

  sileroStatus = 'loading';
  state.diag.vad = 'loading';

  const timeout = sleep(30000).then(() => {
    throw new Error('初始化超时（30 秒）');
  });

  Promise.race([initSilero(), timeout])
    .then(() => {
      sileroStatus = 'ready';
      if (!state) return;
      state.diag.vad = 'silero';
      delete state.diag.vadError;

      // 回填等待期间的音频
      const backlog = pcmBacklog;
      pcmBacklog = [];
      pcmBacklogSamples = 0;
      if (sileroGate) for (const block of backlog) sileroGate.push(block);

      saveSoon(0);
    })
    .catch((err) => {
      sileroStatus = 'failed';
      sileroGate = null;
      sileroVad = null;
      pcmBacklog = [];
      pcmBacklogSamples = 0;
      if (state) {
        state.diag.vad = 'energy';
        state.diag.vadError = String(err?.message || err).slice(0, 160);
        saveSoon(0);
      }
    });
}
async function initSilero() {
  if (settings.sileroVad === false) return;

  const ortGlobal = globalThis.ort;
  if (!ortGlobal?.InferenceSession) throw new Error('onnxruntime 未加载');

  // ORT 1.30 的 wasm 后端先动态 import 一个 .mjs 加载器，再由它去取 .wasm。
  // 两个文件的名字必须对得上，且都得打包进 vendor/（漏过 .mjs，报 "Failed to fetch dynamically imported module"）。
  const base = chrome.runtime.getURL('vendor/');
  ortGlobal.env.wasm.wasmPaths = {
    mjs: `${base}ort-wasm-simd-threaded.mjs`,
    wasm: `${base}ort-wasm-simd-threaded.wasm`
  };
  ortGlobal.env.wasm.numThreads = 1; // 没有 COOP/COEP，用单线程
  try {
    ortGlobal.env.logLevel = 'error';
  } catch {
    /* 老版本可能没有这个字段 */
  }

  const res = await fetch(chrome.runtime.getURL('vendor/silero_vad_v5.onnx'));
  if (!res.ok) throw new Error(`模型加载失败 HTTP ${res.status}`);

  const modelBuffer = await res.arrayBuffer();
  const rate = segmenterRate || TARGET_RATE;

  sileroVad = await createSileroVad({ ort: ortGlobal, modelBuffer, sampleRate: rate });
  sileroGate = createSileroGate({ vad: sileroVad, sampleRate: rate });
}

/* ---------------------------- 实时 PCM 通路 ---------------------------- */

/**
 * 用 AudioWorklet 直接拿 16k PCM，边收边切句：一句说完（停顿 600ms）就立刻上传，
 * 不用再等"整块 20 秒录完"。这是把出字延迟从最多 19 秒压到 1 秒级的关键。
 */
async function startPcmCapture() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  pcmCtx = new Ctx({ sampleRate: TARGET_RATE });
  segmenterRate = pcmCtx.sampleRate || TARGET_RATE;

  await pcmCtx.audioWorklet.addModule('lib/pcm-worklet.js');

  pcmSource = pcmCtx.createMediaStreamSource(stream);
  pcmNode = new AudioWorkletNode(pcmCtx, 'pcm-tap', { processorOptions: { blockSize: 2048 } });

  // 关键：必须连到 destination（这里用 0 增益），否则节点不会被拉取处理
  pcmSink = pcmCtx.createGain();
  pcmSink.gain.value = 0;
  pcmNode.connect(pcmSink);
  pcmSink.connect(pcmCtx.destination);

  segmenter = createStreamingSegmenter(segmenterRate, {});
  pcmOffsetMs = Date.now() - state.startedAt;
  pcmBlocks = 0;
  silentRunMs = 0;

  // 可选：同时把音频写进 WAV 文件（边录边写，不占内存）
  if (settings.saveAudio) {
    try {
      const name = `tab-audio-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`;
      audioWriter = await createWavWriter(name, segmenterRate);
      state.diag.audioFile = name;
    } catch (err) {
      state.diag.saveAudioError = String(err?.message || err).slice(0, 160);
    }
  }

  // 加载 Silero：后台进行，不阻塞录制（就绪后会回填这段期间的音频）
  startSileroLoad();

  let markFirst = null;

  // 停止时让 worklet 把不满一块的尾巴吐出来，否则最后一个字会被截掉
  pcmFlushResolve = null;
  pcmFlushPromise = new Promise((resolve) => {
    pcmFlushResolve = resolve;
  });
  const firstBlock = new Promise((resolve) => {
    markFirst = resolve;
  });

  pcmNode.port.onmessage = (event) => {
    const data = event.data;
    // worklet 的 flush 回执是对象、不是音频块；混在一起会把对象当 Float32Array 处理
    if (data && !(data instanceof Float32Array) && data.type === 'flushed') {
      if (pcmFlushResolve) {
        pcmFlushResolve();
        pcmFlushResolve = null;
      }
      return;
    }
    if (markFirst) {
      markFirst();
      markFirst = null;
    }
    handlePcm(data);
  };

  pcmSource.connect(pcmNode);

  if (pcmCtx.state !== 'running') {
    await withTimeout(pcmCtx.resume(), 500);
  }

  // 等第一块数据：拿不到说明上下文被挂起（自动播放策略），交给上层回退
  await withTimeout(firstBlock, 2500);
  if (!pcmBlocks) throw new Error(`没有收到 PCM 数据（context=${pcmCtx.state}）`);
}

function handlePcm(block) {
  if (!state || state.status !== 'recording' || !segmenter) return;
  pcmBlocks += 1;

  // 静音检测：切成别的标签页后，被捕获的页面可能被暂停/静音，
  // 这时候 VAD 什么都不会产出，用户会以为插件坏了。这里持续盯能量。
  const blockMs = (block.length / (segmenterRate || TARGET_RATE)) * 1000;
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
  const rms = Math.sqrt(sum / Math.max(1, block.length));

  if (rms < 0.002) {
    silentRunMs += blockMs;
    state.diag.silentMs = Math.round(silentRunMs);
  } else {
    silentRunMs = 0;
    state.diag.silentMs = 0;
  }

  const silent = silentRunMs > 8000;
  if (silent !== !!state.diag.silent) {
    state.diag.silent = silent;
    saveSoon(0);
  }

  // 写盘也走串行链，避免 100ms 一块的写入抢 I/O
  if (audioWriter) {
    const w = audioWriter;
    audioChain = audioChain
      .then(() => w.write(block))
      .catch((err) => {
        if (state) state.diag.saveAudioError = String(err?.message || err).slice(0, 160);
      });
  }

  // 送进 Silero：按帧算语音概率，事后按段判定
  if (sileroGate) {
    sileroGate.push(block);
  } else if (sileroStatus === 'loading') {
    // 模型还在加载：先把音频存着，就绪后回填（片头音乐就在这段里，不能漏）
    pcmBacklog.push(block);
    pcmBacklogSamples += block.length;
    while (pcmBacklogSamples > BACKLOG_MAX_SAMPLES && pcmBacklog.length > 1) {
      pcmBacklogSamples -= pcmBacklog.shift().length;
    }
  }

  const emitted = segmenter.push(block);

  // 语音还在继续、但一句还没说完 → 先出个临时预览
  maybeInterim();

  for (const seg of emitted) enqueuePcmSegment(seg);
}

/* ---------------------------- 增量识别（预览） ---------------------------- */

const interimIntervalMs = () => Math.max(1000, Number(settings.interimIntervalMs) || DEFAULTS.interimIntervalMs);
const interimMinMs = () => Math.max(600, Number(settings.interimMinMs) || DEFAULTS.interimMinMs);

/**
 * 增量识别（边说边出字）—— 借鉴 LiveTranslate 的增量 ASR。
 *
 * 和"只做预览"的区别：识别结果里**除了最后一句**（还在说）之外都已经完整了，
 * 所以可以直接提交进正文，并把对应音频从缓冲头部剪掉（trimFront）。
 * 好处是长段独白也能一句一句地出字，而且切点由**文本标点**决定，
 * 不会像能量法那样把句子从中间切断（那正是"定稿比预览还差"的根因）。
 *
 * 防重复靠两件事：剪掉已提交的音频 + 记住已提交的文本尾巴做去重。
 */
function maybeInterim() {
  if (settings.incrementalAsr === false) return;
  if (!state || state.status !== 'recording') return;
  if (interimBusy || !segmenter?.peek) return;
  if (finalsPending > 0) return; // 定稿优先，预览别抢请求配额

  const now = Date.now();
  if (now - lastInterimAt < interimIntervalMs()) return;

  const peek = segmenter.peek();
  if (!peek || peek.durationMs < interimMinMs()) return;

  lastInterimAt = now;
  interimBusy = true;

  const wav = new Blob([encodeWav(peek.samples, TARGET_RATE)], { type: 'audio/wav' });

  (async () => {
    try {
      if (state) state.diag.interimCalls = (state.diag.interimCalls || 0) + 1;

      // 先问 Silero：这段要是音乐/噪声，就别浪费一次请求
      if (sileroGate) {
        const p = await sileroGate.meanProb(peek.startMs, peek.startMs + peek.durationMs);
        if (p != null && p < vadThreshold()) return;
      }

      const raw = await callTranscribe(wav, -1);
      if (!state || state.status !== 'recording') return;

      const text = acceptText(raw, peek.durationMs);
      if (!text) {
        state.diag.interimRejected = (state.diag.interimRejected || 0) + 1;
        return;
      }

      const plan = planInterim({
        text,
        committedTail: interimTail,
        bufferStartMs: pcmOffsetMs + peek.startMs,
        bufferDurationMs: peek.durationMs,
        pending: interimPending
      });

      for (const c of plan.commits) {
        pushItem({
          startMs: c.startMs,
          durationMs: c.durationMs,
          status: 'done',
          text: c.text,
          reason: 'incremental'
        });
      }

      if (plan.commits.length) {
        state.diag.commits = (state.diag.commits || 0) + plan.commits.length;
        interimTail = plan.tail;
        interimPending = plan.pending;
        interimActive = true;

        if (plan.trimMs > 0) {
          const cut = segmenter.trimFront(Math.round((plan.trimMs / 1000) * TARGET_RATE));
          if (cut > 0) state.diag.trimmedMs = (state.diag.trimmedMs || 0) + Math.round((cut / TARGET_RATE) * 1000);
        }
      }

      // 最后一句还在说：显示成灰色预览，等这句说完会被定稿覆盖
      const last = plan.commits[plan.commits.length - 1];
      state.partial = plan.remainder
        ? {
            text: plan.remainder,
            startMs: last ? last.startMs + last.durationMs : Math.round(pcmOffsetMs + peek.startMs),
            durationMs: 0
          }
        : null;

      saveSoon(0);
    } catch {
      /* 预览失败无所谓，定稿还会再来一次 */
    } finally {
      interimBusy = false;
    }
  })();
}

/** 增量提交过之后，把"尾巴识别结果"拼成最终一句：去重叠 + 接碎片 */
function joinRemainder(raw, tail, pending) {
  const stripped = stripCommittedOverlap(String(raw || '').trim(), tail || '');
  const head = pending || '';
  if (!stripped) return head;
  return head ? head + stripped : stripped;
}

function resetInterim() {
  interimTail = '';
  interimPending = '';
  interimActive = false;
}

function releasePcm() {
  try {
    if (pcmNode) {
      pcmNode.port.onmessage = null;
      pcmNode.disconnect();
    }
  } catch {
    /* ignore */
  }
  try {
    if (pcmSource) pcmSource.disconnect();
    if (pcmSink) pcmSink.disconnect();
  } catch {
    /* ignore */
  }
  try {
    if (pcmCtx) pcmCtx.close();
  } catch {
    /* ignore */
  }
  pcmCtx = null;
  pcmNode = null;
  pcmSource = null;
  pcmSink = null;
  segmenter = null;
  sileroGate = null;
  sileroVad = null;
  sileroStatus = 'idle';
  pcmBacklog = [];
  pcmBacklogSamples = 0;
}

/** 一段切好的音频 → 立刻编码上传（不进队列等待，只保持串行以免打爆限流） */
function enqueuePcmSegment(seg) {
  if (!state) return;

  let samples = seg.samples;
  if (segmenterRate && segmenterRate !== TARGET_RATE) {
    samples = resampleBox(samples, segmenterRate, TARGET_RATE);
  }

  const wav = new Blob([encodeWav(samples, TARGET_RATE)], { type: 'audio/wav' });
  const item = pushItem({
    startMs: Math.round(pcmOffsetMs + seg.startMs),
    durationMs: seg.durationMs,
    status: 'uploading',
    reason: seg.reason
  });
  item.bytes = wav.size;
  // 定稿来了，正在说的那句就不算"预览"了
  state.partial = null;
  finalsPending += 1;
  lastInterimAt = 0;
  saveSoon(0);

  uploadChain = uploadChain
    .then(async () => {
      try {
        // 先问 Silero：这一段到底是不是人声？音乐/掌声直接丢，别送去识别
        if (sileroGate) {
          const p = await sileroGate.meanProb(seg.startMs, seg.startMs + seg.durationMs);
          if (p != null) {
            item.vadProb = Number(p.toFixed(3));
            if (p < vadThreshold()) {
              item.status = 'skipped';
              await saveState();
              return;
            }
          }
        }

        const raw = await callTranscribe(wav, item.index);
        item.raw = raw;

        // 增量提交已经出过一部分时，这段是"剩下的尾巴"：去掉重叠、接上攒的碎片
        let text = '';
        if (interimActive) {
          text = acceptText(joinRemainder(raw, interimTail, interimPending), item.durationMs);
          resetInterim();
        } else {
          text = acceptText(raw, item.durationMs);
        }

        if (text) {
          item.text = text;
          item.status = 'done';
        } else {
          // 静音/音乐上编出来的内容，直接丢掉
          item.status = 'skipped';
        }
      } catch (err) {
        item.status = 'error';
        item.error = String(err?.message || err);
        if (state) state.lastError = item.error;
      }
      await saveState();
    })
    .finally(() => {
      finalsPending = Math.max(0, finalsPending - 1);
    })
    .catch(() => {});
}

/**
 * VAD 自检：一步步走完"加载运行时 → 取模型 → 建会话 → 跑一帧推理"，
 * 失败时返回具体是哪一步挂的，省得靠猜。
 */
async function handleVadSelftest() {
  const out = { ok: false, step: 'start' };
  try {
    if (!globalThis.ort?.InferenceSession) {
      throw new Error('onnxruntime 未加载：vendor/ort.wasm.min.js 没载入（检查 offscreen.html）');
    }
    out.step = 'ort-loaded';

    const base = chrome.runtime.getURL('vendor/');
    globalThis.ort.env.wasm.wasmPaths = {
      mjs: `${base}ort-wasm-simd-threaded.mjs`,
      wasm: `${base}ort-wasm-simd-threaded.wasm`
    };
    globalThis.ort.env.wasm.numThreads = 1;
    out.step = 'config';

    const res = await fetch(`${base}silero_vad_v5.onnx`);
    if (!res.ok) throw new Error(`模型下载失败 HTTP ${res.status}`);
    out.step = 'model-fetch';

    const modelBuffer = await res.arrayBuffer();
    out.modelBytes = modelBuffer.byteLength;
    out.step = 'model-read';

    const vad = await createSileroVad({ ort: globalThis.ort, modelBuffer, sampleRate: 16000 });
    out.step = 'session-created';

    // 灌一帧 300Hz 正弦（模拟有声），看能不能出概率
    const frame = new Float32Array(512);
    for (let i = 0; i < frame.length; i++) frame[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / 16000);

    const started = Date.now();
    const prob = await vad.push(frame);
    out.inferMs = Date.now() - started;
    out.prob = Number(prob.toFixed(3));
    out.step = 'inference';
    out.ok = true;
    return out;
  } catch (err) {
    out.error = String(err?.message || err).slice(0, 300);
    return out;
  }
}

async function handleStart(msg) {
  if (state && (state.status === 'recording' || state.status === 'starting')) {
    return { ok: false, error: '已经有一个转录任务在跑了，请先停止。' };
  }

  // 设置由 popup 每次 START 时带过来；offscreen 读不到 storage，不做自行加载
  settings = { ...DEFAULTS, ...(msg.settings || {}) };
  settings.segmentSeconds = clampSegment(settings.segmentSeconds);

  if (!settings.apiKey) {
    return { ok: false, error: '还没有填 API Key，请先在设置里填好硅基流动的密钥。' };
  }

  clearTimeout(closeTimer);
  segCounter = 0;
  chunkSeq = 0;
  silentRunMs = 0;
  lastInterimAt = 0;
  interimBusy = false;
  uploadChain = Promise.resolve();

  state = {
    status: 'starting',
    tabId: msg.tabId,
    tabTitle: msg.tabTitle || '',
    startedAt: Date.now(),
    stoppedAt: null,
    segments: [],
    transcript: '',
    pending: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    segSeconds: settings.segmentSeconds,
    maxChunkMs: settings.maxChunkMs || DEFAULTS.maxChunkMs,
    model: settings.model,
    lastError: '',
    monitorMuted: false,
    mutedPlayback: false,
    partial: null,
    diag: {}
  };
  await saveState();

  /* --- 1. 拿到标签页音频流 --- */
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: msg.streamId
        }
      },
      video: false
    });
  } catch (err) {
    state.status = 'error';
    state.lastError = `获取标签页音频失败：${err?.message || err}`;
    await saveState();
    return { ok: false, error: state.lastError };
  }

  if (!stream.getAudioTracks().length) {
    state.status = 'error';
    state.lastError = '捕获到的流里没有音轨（该标签页可能本来就没有声音）。';
    await saveState();
    releaseStream();
    return { ok: false, error: state.lastError };
  }

  /* --- 2. 把声音放回给用户听 ---
     tabCapture 会把标签页的声音从扬声器"夺走"，不回放的话用户看视频就没声音了。
     主用 Web Audio（source → destination），失败再退回 <audio srcObject>。 */
  await setupMonitor();

  /* --- 3. 标签页音频消失（关闭标签页 / 停止播放）时收尾 --- */
  const track = stream.getAudioTracks()[0];
  track.addEventListener('ended', () => {
    stopInternal('标签页音频已结束');
  });

  /* --- 4. 开跑：优先走实时 PCM 通路，失败退回 MediaRecorder --- */
  state.status = 'recording';
  await saveState();

  try {
    await startPcmCapture();
    state.diag.mode = 'pcm';
  } catch (err) {
    releasePcm();
    state.diag.mode = 'recorder';
    state.diag.pcmError = String(err?.message || err).slice(0, 160);
    try {
      startSegment();
    } catch (err2) {
      state.status = 'error';
      state.lastError = `启动录制失败：${err2?.message || err2}`;
      releaseStream();
      await saveState();
      return { ok: false, error: state.lastError };
    }
  }

  await saveState();
  return { ok: true };
}

/* ---------------------------- 分段录制 ---------------------------- */

function pickMimeType() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4'
  ];
  for (const type of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      /* ignore */
    }
  }
  return undefined; // 交给浏览器自己选
}

/**
 * 关键点：每段都用"新的 MediaRecorder + 不设 timeslice"。
 * 如果对一个 recorder 用 timeslice 切 chunk，只有第一块带 WebM 头，
 * 后面的块单独 decodeAudioData 会直接报错 —— 这是最常见的踩坑点。
 */
function startSegment() {
  if (!stream || !stream.active || !state || state.status !== 'recording') return;

  const mimeType = pickMimeType();
  const rec = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 128000 } : undefined);
  const chunks = [];
  const startOffsetMs = Date.now() - state.startedAt;
  // 第一段短、后面按设置：让第一句文字尽快出现
  const limitMs = (chunkSeq === 0 ? Math.min(state.segSeconds, FIRST_SEGMENT_SECONDS) : state.segSeconds) * 1000;
  chunkSeq += 1;

  rec.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };

  rec.onstop = () => {
    clearTimeout(segTimer);
    segTimer = null;

    const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });

    // 先无缝接上下一段，再做耗时的解码/切句/上传
    if (state && state.status === 'recording' && stream && stream.active) {
      try {
        startSegment();
      } catch (err) {
        noteError(`无法开始下一段：${err?.message || err}`);
      }
    }

    if (blob.size > 1500) {
      enqueueChunk(blob, startOffsetMs);
    }
  };

  rec.onerror = (event) => {
    noteError(`录制出错：${event?.error?.message || 'unknown'}`);
  };

  recorder = rec;
  state.diag.mimeType = rec.mimeType || mimeType || '(浏览器默认)';
  rec.start();
  saveSoon();

  segTimer = setTimeout(() => {
    if (rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
  }, limitMs);
}

/* ---------------------------- 录音块 → 句子 → 上传 ---------------------------- */

function pushItem(patch) {
  if (!state) return null;
  const item = {
    index: segCounter++,
    startMs: 0,
    durationMs: 0,
    status: 'queued',
    text: '',
    error: '',
    bytes: 0,
    ...patch
  };
  state.segments.push(item);
  return item;
}

/**
 * 一个录音块（默认 20 秒）进来后：
 *   解码 → 单声道 16k → 按静音切成句子 → 每句单独上传
 * 这样每句都自带精确的开始时间和时长，字幕才能按时间轴走。
 */
function enqueueChunk(blob, chunkStartMs) {
  if (!state) return;

  uploadChain = uploadChain
    .then(() => handleChunk(blob, chunkStartMs))
    .catch((err) => {
      noteError(String(err?.message || err));
    });
}

async function handleChunk(blob, chunkStartMs) {
  if (!state) return;

  let samples;
  try {
    samples = await blobToSamples(blob);
  } catch (err) {
    pushItem({
      startMs: chunkStartMs,
      status: 'error',
      error: `音频解码失败：${err?.message || err}`
    });
    await saveState();
    return;
  }

  const regions = detectSpeechRegions(samples, TARGET_RATE, {
    maxRegionMs: settings.maxChunkMs || DEFAULTS.maxChunkMs
  });

  if (!regions.length) {
    // 整块都是静音/音乐，没有可识别的内容
    pushItem({
      startMs: chunkStartMs,
      durationMs: Math.round((samples.length / TARGET_RATE) * 1000),
      status: 'skipped'
    });
    await saveState();
    return;
  }

  for (const region of regions) {
    if (!state) return;

    const item = pushItem({
      startMs: chunkStartMs + region.startMs,
      durationMs: region.durationMs,
      status: 'uploading'
    });
    saveSoon(0);

    try {
      const slice = samples.subarray(region.startSample, region.endSample);
      const wav = new Blob([encodeWav(slice, TARGET_RATE)], { type: 'audio/wav' });
      item.bytes = wav.size;
      const raw = await callTranscribe(wav, item.index);
      item.raw = raw;
      const text = acceptText(raw, item.durationMs);
      if (text) {
        item.text = text;
        item.status = 'done';
      } else {
        item.status = 'skipped';
      }
    } catch (err) {
      item.status = 'error';
      item.error = String(err?.message || err);
      if (state) state.lastError = item.error;
    }

    await saveState();
  }
}

/* ---------------------------- 音频转换 + 上传 ---------------------------- */

function getDecodeContext() {
  if (!decodeCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    decodeCtx = new Ctx();
  }
  return decodeCtx;
}

function joinUrl(baseUrl, path) {
  const base = String(baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  return base + path;
}

/* ---------------------------- 术语表 / 事后纠错 ---------------------------- */

let glossaryCache = null;
let glossarySource = null;

function glossaryOf() {
  const text = settings.glossary || DEFAULT_GLOSSARY_TEXT;
  if (glossarySource !== text) {
    glossarySource = text;
    glossaryCache = parseGlossary(text);
  }
  return glossaryCache;
}

/** 识别结果先过一遍本地术语表（零延迟），剩下的错字靠"校正全文" */
function finalize(text) {
  return applyGlossary(String(text || '').trim(), glossaryOf());
}

/**
 * 决定这段话该不该收：术语替换 → 幻觉过滤。
 * 幻觉来自"片头音乐被当成语音"这类情况，必须丢掉，
 * 否则字幕里会冒出 "I'm a man of few words." 这种句子。
 */
function acceptText(raw, durationMs) {
  const text = finalize(raw);
  if (!text) return '';
  if (looksLikeHallucination(text, durationMs)) return '';
  return text;
}

function fmtMmSs(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

async function callChat(messages) {
  const url = joinUrl(settings.baseUrl, '/chat/completions');
  const model = settings.correctModel || DEFAULTS.correctModel;

  const res = await requestText(
    url,
    {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: 2048 })
  },
    60000
  );

  const text = res.text;
  if (!res.ok) {
    if (res.status === 404) throw new Error(`纠错模型不存在（404），检查模型名：${model}`);
    if (res.status === 401 || res.status === 403) throw new Error(`API Key 无权使用纠错模型（${res.status}）`);
    throw new Error(`纠错接口 HTTP ${res.status}：${text.slice(0, 200)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('纠错接口返回了非 JSON');
  }
  return String(data?.choices?.[0]?.message?.content || '');
}

/* ---------------------------- 翻译（双语字幕） ---------------------------- */

/**
 * 调翻译接口（默认 DeepSeek，和识别接口是两套配置）。
 * 一轮一次请求，失败就整批失败——字幕错位比没翻译糟糕。
 */
/**
 * 模型名候选：各家命名不一样（deepseek-flash / deepseek-chat / 带厂商前缀的），
 * 配置里错一个词就整批失败，所以遇到"模型不存在"时自动换下一个试。
 */
const TRANSLATE_MODEL_CANDIDATES = [
  'deepseek-flash',
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-ai/DeepSeek-V3',
  'Qwen/Qwen2.5-7B-Instruct'
];

async function callTranslateApiOnce(messages, model) {
  const base = settings.translateBaseUrl || DEFAULTS.translateBaseUrl;
  const key = settings.translateApiKey || settings.apiKey;
  if (!key) throw new Error('没有填翻译用的 API Key');

  const res = await requestText(
    joinUrl(base, '/chat/completions'),
    {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0.2, max_tokens: 4096 })
  },
    90000
  );

  const text = res.text;
  if (res.ok) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('翻译接口返回了非 JSON');
    }
    return String(data?.choices?.[0]?.message?.content || '');
  }

  const err = new Error(`翻译接口 HTTP ${res.status}：${text.slice(0, 200)}`);
  err.status = res.status;
  err.body = text;
  throw err;
}

async function callTranslateApi(messages) {
  const configured = settings.translateModel || DEFAULTS.translateModel;
  const tried = [];
  const queue = [configured, ...TRANSLATE_MODEL_CANDIDATES.filter((m) => m !== configured)];

  let lastErr = null;
  for (const model of queue) {
    try {
      const out = await callTranslateApiOnce(messages, model);
      if (model !== configured) {
        // 自动挑对了就记住，之后不再白白失败一次
        settings.translateModel = model;
        if (state) state.diag.translateModel = model;
      }
      return out;
    } catch (e) {
      lastErr = e;
      tried.push(`${model}(${e.status || 'x'})`);
      // 只有"模型不存在 / 参数不认"才换名字；鉴权、限流、超时都不该换
      const looksLikeModelIssue = e.status === 400 || e.status === 404;
      if (!looksLikeModelIssue) break;
    }
  }

  const authHint = lastErr?.status === 401 || lastErr?.status === 403 ? '：Key 没有权限' : '';
  const body = lastErr?.body ? '｜' + String(lastErr.body).slice(0, 160) : '';
  throw new Error(`翻译失败${authHint}（试过 ${tried.join(' → ')}）${body}`);
}


/** 把当前会话里还没翻译的句子翻掉（原地更新 state） */
async function handleTranslateAll() {
  if (!state || !Array.isArray(state.segments) || !state.segments.length) {
    return { ok: false, error: '还没有字幕可翻译' };
  }
  if (state.diag?.translating) return { ok: false, error: '正在翻译中，等它跑完' };

  const target = settings.translateTarget || DEFAULTS.translateTarget;
  const todo = state.segments.filter((s) => s.status === 'done' && needsTranslation(s));
  if (!todo.length) {
    const stats = translationStats(state.segments);
    return { ok: true, translated: 0, ...stats, message: '全部句子都已经有译文' };
  }

  state.diag = state.diag || {};
  state.diag.translating = true;
  state.diag.translateDone = 0;
  state.diag.translateTotal = todo.length;
  state.diag.translateError = '';
  await saveState();

  let translated = 0;
  try {
    const failed = [];
    for (const batch of chunkTexts(todo, TRANSLATE_BATCH)) {
      if (!state?.diag?.translating) break; // 被取消

      const askBatch = async (list) => {
        const messages = buildTranslateMessages(list.map((s) => s.text), { target });
        const reply = await callTranslateApi(messages);
        return parseTranslateReply(reply, list.length);
      };

      let parsed = await askBatch(batch);

      // 行数对不上（模型合并/拆分了行）→ 拆成两半各试一次，别整批丢
      if (!parsed && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        const first = await askBatch(batch.slice(0, mid));
        const second = await askBatch(batch.slice(mid));
        if (first && second) {
          parsed = [...first, ...second];
          if (state) state.diag.splitTranslateRetries = (state.diag.splitTranslateRetries || 0) + 1;
        }
      }

      if (!parsed) {
        // 拆半仍不行：记下这些句子，绝不按位置硬塞（错位比没译更糟）
        failed.push(...batch);
        if (state) {
          state.diag.translateError = '有 ' + batch.length + ' 句的译文行数对不上，已跳过（再点一次会补译）';
        }
        continue;
      }

      // 回填：按原 segments 的位置写
      const byIndex = new Map(batch.map((s, i) => [s.index, parsed[i]]));
      state.segments = state.segments.map((s) => (byIndex.has(s.index) ? { ...s, translation: byIndex.get(s.index) } : s));
      translated += batch.length;
      state.diag.translateDone = translated;
      await saveState();
    }

    const stats = translationStats(state.segments);
    return {
      ok: true,
      translated,
      ...stats,
      failed: failed.length,
      target,
      model: settings.translateModel || DEFAULTS.translateModel
    };
  } catch (err) {
    if (state) state.diag.translateError = String(err?.message || err);
    return { ok: false, error: String(err?.message || err), translated };
  } finally {
    if (state) {
      state.diag.translating = false;
      await saveState();
    }
  }
}

/** 取消翻译 */
function cancelTranslate() {
  if (!state?.diag?.translating) return { ok: false, error: '当前没有在翻译' };
  state.diag.translating = false;
  saveState();
  return { ok: true };
}

const CORRECT_BATCH = 40;

/* ---------------------------- 离线精校 ---------------------------- */

/** 每次处理 3 分钟，控制内存（1 小时音频解码后是 230MB，不能一次全读） */
const REFINE_WINDOW_SEC = 180;

/** 从我们自己写出的 WAV 里取出 PCM（16bit 单声道） */
function wavToSamples(arrayBuffer) {
  if (arrayBuffer.byteLength < 44) throw new Error('WAV 文件太短');
  const view = new DataView(arrayBuffer);
  const ascii = (o, n) => String.fromCharCode(...new Uint8Array(arrayBuffer, o, n));

  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= arrayBuffer.byteLength) {
    const id = ascii(off, 4);
    const size = view.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        rate: view.getUint32(body + 4, true),
        channels: view.getUint16(body + 2, true),
        bits: view.getUint16(body + 14, true)
      };
    } else if (id === 'data') {
      data = { offset: body, size: Math.min(size, arrayBuffer.byteLength - body) };
      break;
    }
    off = body + size + (size % 2);
  }

  if (!fmt || !data) throw new Error('WAV 结构无法解析');
  if (fmt.bits !== 16) throw new Error('只支持 16bit WAV');

  // 头里的长度可能是 0（录制中途崩溃，收尾时没来得及回填），
  // 也可能比实际大（文件被截断）。两种情况都按实际可用字节算。
  const available = arrayBuffer.byteLength - data.offset;
  const size = data.size > 0 && data.size <= available ? data.size : available;

  const frames = Math.floor(size / (2 * fmt.channels));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      sum += view.getInt16(data.offset + (i * fmt.channels + c) * 2, true) / 32768;
    }
    out[i] = sum / fmt.channels;
  }
  return { samples: out, rate: fmt.rate };
}

/**
 * 离线精校：拿"同时保存音频"存下来的 WAV，按长上下文重新识别一遍。
 *
 * 为什么值得：实测同一段 8.9 分钟网课
 *   实时（切句 1–6 秒）：146 句 / 1397 字，"帧"只对 12 次，"针/真/贞"错 24 次
 *   离线（20 秒上下文）：81 句 / 1893 字，"帧"对 51 次，"针/真/贞"只错 2 次
 * 差别全在上下文长度上。
 */
/**
 * 把一段完整的 16k 单声道 PCM 按窗口切句后逐段转写。
 * 「离线精校」和「整段提取」共用这一条路——两者的差别只在音频从哪来。
 */
/**
 * 转写一块（≤3 分钟）音频：切句 → 逐段识别 → 密度体检 → 必要时切半重试。
 *
 * 抽出来是因为现在有两条路要共用它：
 *   1. 一段完整的 PCM（整段解码 / 离线精校）；
 *   2. 分片 MP4 边解边送进来（下面 transcribeStreaming）。
 * ctx 里带着跨块共享的状态：已完成的句子、续跑区间、切半重试预算。
 */
async function transcribeBlock(block, offsetMs, ctx) {
  const { maxRegionMs, retry, shouldStop, out, onProgress, done, prior } = ctx;
  const regions = detectSpeechRegions(block, TARGET_RATE, {
    maxRegionMs,
    targetMinMs: 3000,
    minGapMs: 700,
    maxJoinGapMs: 2500
  });

  if (state?.diag) {
    state.diag.ingestBlocks = (state.diag.ingestBlocks || 0) + 1;
    state.diag.ingestRegions = (state.diag.ingestRegions || 0) + regions.length;
  }

  const runOne = async (seg) => {
    const slice = block.subarray(seg.startSample, seg.endSample);
    const wav = new Blob([encodeWav(slice, TARGET_RATE)], { type: 'audio/wav' });
    const raw = await callTranscribe(wav, out.length);
    return { text: acceptText(raw, seg.durationMs), raw, bytes: wav.size };
  };

  for (const region of regions) {
    if (shouldStop && shouldStop()) return; // 用户取消：保留已完成的段
    const absStartMs = offsetMs + region.startMs;

    // 这一段上次已经转过了（断点续跑）
    if (done.length && isCovered(done, absStartMs, region.durationMs)) {
      ctx.skipped += 1;
      continue;
    }

    let parts;
    try {
      const one = await runOne(region);
      parts = [{ ...one, offsetMs: 0, durationMs: region.durationMs }];

      // 密度体检：长段却几乎没字 → 云端大概率截断了（语速快的视频常见）。
      // 切两半重试，信息量明显更大才替换；有次数预算，避免一路翻倍烧钱。
      const why = one.text && retry.budget > 0 ? shouldRetrySplit(one.text, region.durationMs) : '';
      if (why) {
        const halves = splitInHalf(region.startSample, region.endSample);
        if (halves) {
          retry.budget -= 1;
          const halfMs = Math.round(region.durationMs / 2);
          const two = [];
          for (let h = 0; h < halves.length; h++) {
            const r = await runOne({ ...halves[h], durationMs: halfMs });
            if (r.text) two.push({ ...r, offsetMs: h === 0 ? 0 : halfMs, durationMs: halfMs });
          }
          const gained = two.reduce((n, t) => n + informationUnits(t.text), 0);
          if (gained > informationUnits(one.text) * 1.25) {
            parts = two;
            if (state?.diag) {
              state.diag.splitRetries = (state.diag.splitRetries || 0) + 1;
              state.diag.lastSplitReason = why;
            }
          }
        }
      }
    } catch (err) {
      noteError(`第 ${out.length + 1} 段失败：${err?.message || err}`);
      continue;
    }

    for (const seg of parts) {
      if (!seg.text) continue;
      out.push({
        index: out.length,
        startMs: absStartMs + (seg.offsetMs || 0),
        durationMs: seg.durationMs,
        status: 'done',
        text: seg.text,
        raw: seg.raw,
        bytes: seg.bytes
      });
    }

    if (onProgress) await onProgress(out.length, out);
  }
}

function newTranscribeCtx({ maxRegionMs, retryBudget, shouldStop, onProgress, prior }) {
  return {
    maxRegionMs,
    retry: { budget: retryBudget },
    shouldStop,
    onProgress,
    prior: prior || [],
    out: [],
    skipped: 0,
    done: coveredRanges(prior)
  };
}

function finishTranscribeCtx(ctx) {
  if (ctx.skipped && state?.diag) {
    state.diag.ingestResumed = (state.diag.ingestResumed || 0) + ctx.skipped;
    state.diag.ingestResumedSec = coveredSeconds(ctx.done);
  }
  return mergeTimeline(ctx.prior, ctx.out);
}

/**
 * 把一段完整的 16k 单声道 PCM 按窗口切句后逐段转写。
 * 「离线精校」和「整段提取」共用这一条路——两者的差别只在音频从哪来。
 */
async function transcribeWindowed(samples, opts = {}) {
  const { maxRegionMs = 12000, onProgress, shouldStop, retryBudget = 24, prior = [] } = opts;
  const ctx = newTranscribeCtx({ maxRegionMs, retryBudget, shouldStop, onProgress, prior });
  const total = samples.length;
  const winSamples = REFINE_WINDOW_SEC * TARGET_RATE;

  for (let start = 0; start < total; start += winSamples) {
    if (shouldStop && shouldStop()) break;
    const end = Math.min(total, start + winSamples);
    const window = samples.subarray(start, end);
    await transcribeBlock(window, Math.round((start / TARGET_RATE) * 1000), ctx);
    if (onProgress) await onProgress(ctx.out.length, ctx.out);
  }

  return finishTranscribeCtx(ctx);
}

/**
 * 边解边转：pullChunk() 每次给一块 16k 单声道 PCM（返回 null 表示结束）。
 *
 * 这是「83 分钟视频不再撑爆内存」的关键：任何时刻内存里只有当前 3 分钟一块，
 * 而不是整条音轨的 PCM（83 分钟 16k 双声道是 638MB）。
 */
async function transcribeStreaming(pullChunk, opts = {}) {
  const { maxRegionMs = 12000, onProgress, shouldStop, retryBudget = 24, prior = [] } = opts;
  const ctx = newTranscribeCtx({ maxRegionMs, retryBudget, shouldStop, onProgress, prior });
  const blockSamples = REFINE_WINDOW_SEC * TARGET_RATE;

  let buf = new Float32Array(blockSamples);
  let filled = 0;
  let consumedMs = 0;

  const flush = async () => {
    if (!filled) return;
    await transcribeBlock(buf.subarray(0, filled), consumedMs, ctx);
    consumedMs += Math.round((filled / TARGET_RATE) * 1000);
    filled = 0;
    if (onProgress) await onProgress(ctx.out.length, ctx.out);
  };

  for (;;) {
    if (shouldStop && shouldStop()) break;
    const chunk = await pullChunk();
    if (!chunk || !chunk.length) break;

    let off = 0;
    while (off < chunk.length) {
      const take = Math.min(blockSamples - filled, chunk.length - off);
      buf.set(chunk.subarray(off, off + take), filled);
      filled += take;
      off += take;
      if (filled >= blockSamples) await flush();
    }
  }

  await flush();
  return finishTranscribeCtx(ctx);
}

/* ---------------------------- 整段提取（直链） ---------------------------- */

/** 单个媒体文件的上限：超过就别在浏览器里解码了，改用实时录制 */
/** 单次下载的文件上限：再大就改用实时录制（真正的判据是内存，不是能不能下） */
const INGEST_MAX_BYTES = 600 * 1024 * 1024;
const INGEST_MAX_SECONDS = 45 * 60;

/**
 * offscreen 文档的内存预算。
 *
 * 实测教训：45 分钟的视频按默认 48k 解码，AudioBuffer 就是 1.04GB（立体声），
 * 加上文件本身和单声道拷贝，峰值能到 2.3GB —— 浏览器会直接把文档挂起，
 * 而且不给任何报错，用户只看到卡在提取中永远不动。
 *
 * 现在：解码时就降到 16k（峰值降到约 1/6），并且按估算面积提前拒绝。
 * 宁可明确告诉用户这个视频太大、请用实时转录或截取前 20 分钟，
 * 也不要跑到一半被静默杀掉。
 */
const INGEST_MEM_BUDGET_MB = 480;

/** 解码时就把采样率降到 16k：AudioBuffer 直接小 3 倍，还对上了识别模型的采样率 */
const INGEST_DECODE_RATE = 16000;

/**
 * 从直链媒体整段提取字幕——**不用等播放**。
 *
 * 这是 tabCapture 之外的回头路：页面里的媒体如果是直链 MP4/m4a/MP3，
 * 就没必要"录声音"，直接把文件下载下来解码、整段转写，播放前就能拿到全稿。
 * 时间轴天然对齐（相对文件开头），比录制推算更准。
 */
/**
 * 把这次的结果异步存进「字幕库」（按 videoKey）。
 * 不 await —— 存库慢不该拖住"已完成"状态；失败也只记进 diag。
 */
function waitSaveDoc(items) {
  const key = state?.videoKey;
  if (!key) return;

  const doc = buildDoc({
    key,
    segments: items,
    model: state.model || settings.model || '',
    title: state.tabTitle || state.diag?.ingestUrl || '',
    durationMs: state.diag?.ingestDurationMs || 0,
    createdAt: Date.now()
  });
  if (!doc) return;

  chrome.runtime
    .sendMessage({ type: 'DOC_SAVE', doc })
    .then((res) => {
      if (state) state.diag.librarySaved = !!res?.ok;
    })
    .catch(() => {});
}
/** 取消正在跑的整段提取（已转好的句子会保留） */
function cancelIngest() {
  if (!state?.diag?.ingesting) return { ok: false, error: '当前没有在提取' };
  ingestToken += 1;
  state.diag.ingesting = false;
  state.diag.ingestPhase = 'cancelled';
  if (state.status === 'processing') {
    state.status = 'stopped';
    state.stoppedAt = Date.now();
  }
  saveState();
  return { ok: true };
}
/**
 * 统一的会话初始化：直链提取和"镜像字节提取"都从这里开始。
 * 返回 { ok } ；失败时带上给用户看的原因。
 */
function beginIngestSession(videoKey, expectDurationMs = 0, maxMinutes = 0, sourceLabel = 'url') {
  // 断点续跑：先记住上一次的句子（state 可能马上要被重置成新会话）
  const prevKey = state?.videoKey || '';
  const prevDone = Array.isArray(state?.segments)
    ? state.segments.filter((s) => s && s.status === 'done' && s.text)
    : [];

  if (!state || state.status === 'stopped' || state.status === 'error') {
    state = {
      status: 'processing',
      tabId: null,
      tabTitle: '',
      startedAt: Date.now(),
      stoppedAt: null,
      segments: [],
      transcript: '',
      pending: 0,
      done: 0,
      failed: 0,
      skipped: 0,
      segSeconds: settings.segmentSeconds,
      maxChunkMs: settings.maxChunkMs || DEFAULTS.maxChunkMs,
      model: settings.model,
      lastError: '',
      monitorMuted: false,
      mutedPlayback: false,
      partial: null,
      diag: {}
    };
  }

  state.status = 'processing';
  state.diag = state.diag || {};
  state.diag.ingesting = true;
  state.diag.ingestPhase = 'download';
  state.diag.ingestBytes = 0;
  state.diag.ingestDone = 0;
  state.diag.ingestError = '';
  state.diag.source = sourceLabel; // url = 直链下载；mirror = 播放器字节镜像

  // 这份稿子属于哪个视频（隔离 + 入库都用它）
  state.videoKey = videoKey || '';
  state.ingestPrior = prevKey && prevKey === state.videoKey ? prevDone : [];
  state.ingestMaxMinutes = Number.isFinite(maxMinutes) && maxMinutes > 0 ? Math.min(600, Math.round(maxMinutes)) : 0;
  state.expectDurationMs = Number.isFinite(expectDurationMs) && expectDurationMs > 0 ? expectDurationMs : 0;
  saveState();

  return { ok: true };
}

function startIngest(url, videoKey, maxMinutes = 0, expectDurationMs = 0) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: '只支持 http(s) 直链' };
  if (!settings.apiKey) return { ok: false, error: '缺少 API Key' };
  if (state?.diag?.ingesting) return { ok: false, error: '正在整段提取中，等它跑完再点' };

  // 这份稿子属于哪个视频（隔离 + 入库都用它）。
  // 调用方没给就用媒体地址兜底——否则会「提取成功但字幕库是空的」（真机踩过）。
  const key = videoKey || normalizeVideoUrl(target);
  const started = beginIngestSession(key, expectDurationMs, maxMinutes, 'url');
  if (!started.ok) return started;

  state.diag.ingestUrl = target.slice(0, 300);
  saveState();

  const myToken = ++ingestToken;
  runIngest(target, myToken).catch(() => {});

  return { ok: true, started: true };
}

function decodeCtor() {
  const G = typeof globalThis !== 'undefined' ? globalThis : self;
  return G.OfflineAudioContext || G.AudioContext;
}

/**
 * 关掉解码上下文。
 *
 * 注意：OfflineAudioContext **没有 close()**（只有 AudioContext 有），
 * 之前直接 `ctx.close()` 会让整个提取在收尾时抛 
 * `ctx.close is not a function`，前面转的全白费（真机踩过）。
 */
function closeCtx(ctx) {
  try {
    if (ctx && typeof ctx.close === 'function') {
      const r = ctx.close();
      if (r && typeof r.catch === 'function') return r.catch(() => {});
    }
  } catch {
    /* 关不掉就算了，不影响结果 */
  }
  return Promise.resolve();
}

/**
 * 分片 MP4：**边解边转**。
 *
 * 每片只解码几百 KB（实测 B 站 5 秒一片、196KB），解出来立刻混成单声道喂给转写器，
 * 转完就丢。任何时刻内存里只有「一片 PCM + 三分钟缓冲」，与视频多长无关。
 * 83 分钟的视频整段解码要 638MB（会被浏览器静默回收），这里只要几十 MB。
 */
async function transcribeFragments(buf, plan, prior, myToken) {
  const bytes = new Uint8Array(buf);
  const init = bytes.slice(0, plan.initEnd);

  // 这条地址里没有音轨就别硬解。抖音的音轨和视频轨是两个 URL，抓到 media-video 时
  // 解码会报 Unable to decode audio data，最后却显示「整段都是音乐」，误导性很强。
  if (!hasAudioTrack(init)) {
    throw new Error(
      '这条地址里没有音轨（抓到的是纯视频轨）。请先播放几秒，让播放器去取 media-audio 那条，' +
        '再点「探测本页媒体」确认选中的是音轨再提取。'
    );
  }
  const Ctx = decodeCtor();
  let ctx = new Ctx(1, 1, INGEST_DECODE_RATE);
  const total = plan.spans.length;
  // 每 RESET_EVERY 片换一个上下文：解码器内部若攒了缓冲，也不会一路涨到被回收
  const RESET_EVERY = 150;
  const maxSec = (state.ingestMaxMinutes || 0) * 60;
  let index = 0;
  let decodedSec = 0;

  state.diag.ingestMode = 'fmp4';
  state.diag.ingestFragments = total;

  try {
    const pullChunk = async () => {
      while (index < total) {
        const span = plan.spans[index++];
        state.diag.ingestDone = index;

        // 只提取前 N 分钟：解够就停，省钱
        if (maxSec && decodedSec >= maxSec) return null;

        if (index % RESET_EVERY === 0) {
          await closeCtx(ctx);
          ctx = new Ctx(1, 1, INGEST_DECODE_RATE);
        }
        const blob = new Blob([init, bytes.subarray(span.start, span.end)], { type: 'video/mp4' });
        try {
          const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
          decodedSec += audio.duration || 0;
          state.diag.ingestDecodedSec = Math.round(decodedSec);
          state.diag.ingestFragDone = index;

          // 立刻拷成独立数组再返回：返回 AudioBuffer 的视图会让整块解码缓冲
          // 一直被引用（1000 片就是几百 MB 的垃圾），这是内存一路上涨的原因。
          const mono = mixToMonoInPlace(audio);
          const copy = new Float32Array(mono.length);
          copy.set(mono);
          return copy;
        } catch (err) {
          // 单片坏了不影响整条：记一笔继续下一片
          noteError(`第 ${index} 片解不开：${err?.message || err}`);
          state.diag.ingestBadFragments = (state.diag.ingestBadFragments || 0) + 1;
        }
      }
      return null;
    };

    const items = await transcribeStreaming(pullChunk, {
      prior,
      shouldStop: () => myToken !== ingestToken,
      retryBudget: Number.isFinite(settings.splitRetryBudget) ? settings.splitRetryBudget : 24,
      onProgress: ingestOnProgress
    });
    state.diag.ingestDurationMs = Math.round(decodedSec * 1000);
    state.diag.ingestDecodedSec = Math.round(decodedSec);
    return items;
  } finally {
    await closeCtx(ctx);
  }
}

/** 一整段 PCM：小文件走这条路（解码一次，内存可控） */
async function transcribeWholeFile(buf, prior, myToken) {
  const Ctx = decodeCtor();
  const ctx = new Ctx(1, 1, INGEST_DECODE_RATE);
  let audio;
  try {
    audio = await ctx.decodeAudioData(buf);
  } catch (err) {
    throw new Error(`解码失败：${err?.message || err}（若是 B 站 m4s，属于分片 MP4，浏览器解码器可能不支持）`);
  }

  if (!Number.isFinite(audio.duration) || !audio.duration) {
    await closeCtx(ctx);
    throw new Error('解码后拿不到时长');
  }
  if (audio.duration > INGEST_MAX_SECONDS) {
    await closeCtx(ctx);
    throw new Error(`音频 ${Math.round(audio.duration / 60)} 分钟，超过 45 分钟上限，改用实时录制`);
  }

  // 估算真正要占的内存：文件缓冲 + 解码后的 PCM（立体声还要一份单声道）
  const pcmMB = Math.round((audio.length * audio.numberOfChannels * 4) / 1048576);
  const fileMB = Math.round(buf.byteLength / 1048576);
  const monoMB = audio.numberOfChannels > 1 ? Math.round(pcmMB / audio.numberOfChannels) : 0;
  const needResample = audio.sampleRate !== TARGET_RATE;
  const estPeakMB = fileMB + pcmMB + monoMB + (needResample ? monoMB : 0);
  state.diag.ingestFileMB = fileMB;
  state.diag.ingestPcmMB = pcmMB;
  state.diag.ingestEstPeakMB = estPeakMB;
  state.diag.ingestMode = 'whole';
  if (estPeakMB > INGEST_MEM_BUDGET_MB) {
    await closeCtx(ctx);
    const minutes = Math.round(audio.duration / 60);
    throw new Error(
      `这个视频约 ${minutes} 分钟，浏览器解码要占约 ${estPeakMB}MB 内存` +
        `（文件 ${fileMB}MB + PCM ${pcmMB}MB），超过 ${INGEST_MEM_BUDGET_MB}MB 的安全上限。` +
        `这条音轨不是分片 MP4，没法边解边转；请改用实时转录，或先把音频截到 20 分钟以内再提取。`
    );
  }

  const durationMs = Math.round(audio.duration * 1000);
  const sourceRate = audio.sampleRate;
  let mono = mixToMonoInPlace(audio);
  const samples = needResample ? resampleBox(mono, sourceRate, TARGET_RATE) : mono;
  mono = null;
  audio = null;
  await closeCtx(ctx);
  state.diag.ingestPcmMB = Math.round((samples.length * 4) / 1048576);
  state.diag.ingestDurationMs = durationMs;

  // 核对"下载到的音频是不是当前这条视频"。
  // 抖音下滑页会把别的视频的音轨也预加载，抓错时下载下来的时长完全对不上
  // （实测：95 秒的视频抓到了 645 秒的音轨），转完才发现白花钱。
  const expect = state.expectDurationMs || 0;
  if (expect > 8000) {
    const diff = Math.abs(durationMs - expect);
    state.diag.ingestDurationDiffMs = diff;
    if (diff > Math.max(5000, expect * 0.15)) {
      throw new Error(
        `抓到的音轨不是当前这条视频：下载音频 ${Math.round(durationMs / 1000)} 秒，` +
          `页面视频 ${Math.round(expect / 1000)} 秒。下滑式信息流会把别的视频预加载进来，` +
          `点「探测本页媒体」重挑一次；实在抓不准就用「实时转录」。`
      );
    }
  }

  const maxSec = (state.ingestMaxMinutes || 0) * 60;
  const usable = maxSec && samples.length > maxSec * TARGET_RATE
    ? samples.subarray(0, maxSec * TARGET_RATE)
    : samples;
  if (usable !== samples && state?.diag) {
    state.diag.ingestTrimmedSec = Math.round(maxSec);
    state.diag.ingestDurationMs = Math.round((usable.length / TARGET_RATE) * 1000);
  }

  return transcribeWindowed(usable, {
    prior,
    shouldStop: () => myToken !== ingestToken,
    retryBudget: Number.isFinite(settings.splitRetryBudget) ? settings.splitRetryBudget : 24,
    onProgress: ingestOnProgress
  });
}

/** 进度回调：落盘 + 每 8 句存一次库（被挂起也不白跑） */
let checkpointAt = 0;
async function ingestOnProgress(count, items) {
  state.diag.ingestDone = count;
  if (count - checkpointAt >= 8) {
    checkpointAt = count;
    if (items && items.length) waitSaveDoc(items);
  }
  await saveState();
}

async function runIngest(url, myToken) {
  const t0 = Date.now();
  try {
    /* --- 1. 下载 --- */
    const res = await fetch(url);
    if (!res.ok) {
      // 这些状态码的意义差别很大，直接告诉用户下一步该做什么
      const hints = {
        403: 'CDN 拒绝了请求（可能要 Referer/防盗链，或签名已过期）',
        404: '地址失效（B 站的签名 URL 有效期很短，过几分钟就会 404，重开播放页再提取）',
        412: 'CDN 拒绝（多半是 Referer/防盗链）'
      };
      // 把 CDN 的响应体也带出来：B 站会回 JSON 说明到底哪一步不合法
      let body = '';
      try {
        body = (await res.text()).slice(0, 200);
      } catch {
        body = '';
      }
      throw new Error(
        `下载失败 HTTP ${res.status}${hints[res.status] ? '：' + hints[res.status] : ''}${body ? '｜响应：' + body : ''}`
      );
    }

    const buf = await res.arrayBuffer();
    await ingestBuffer(buf, myToken, t0);
  } catch (err) {
    if (state) {
      state.diag.ingesting = false;
      state.diag.ingestPhase = 'error';
      state.diag.ingestError = String(err?.message || err).slice(0, 300);
      if (state.status === 'processing') state.status = 'stopped';
      state.stoppedAt = state.stoppedAt || Date.now();
      await saveState().catch(() => {});
    }
  }
}

/**
 * 拿到字节之后的公共流程：判断容器 → 分片/整段转写 → 存库 → 纠错。
 *
 * 抽出来是因为现在有两个来源：
 *   1. 直链下载（runIngest）；
 *   2. 播放器 MSE 字节镜像（blob: 站点唯一可靠的路，见 startMirrorIngest）。
 */
async function ingestBuffer(buf, myToken, t0 = Date.now()) {
  {
    if (buf.byteLength > INGEST_MAX_BYTES) {
      throw new Error(`文件太大（${Math.round(buf.byteLength / 1048576)}MB），改用实时录制`);
    }
    state.diag.ingestBytes = buf.byteLength;
    state.diag.ingestPhase = 'decode';
    await saveState();

    /* --- 2. 分片 MP4（B 站 m4s / DASH）：边解边转，内存只跟一片有关 --- */
    const prior = state.ingestPrior || [];
    if (prior.length) {
      state.diag.ingestResumeFrom = prior.length;
      await saveState();
    }

    state.diag.ingestPhase = 'decode';
    checkpointAt = 0;
    await saveState();

    let plan = null;
    try {
      plan = planFragments(new Uint8Array(buf));
    } catch (err) {
      state.diag.ingestPlanError = String(err?.message || err).slice(0, 120);
    }

    state.diag.ingestPhase = 'transcribe';
    await saveState();

    let items;
    if (plan && plan.ok && plan.spans.length > 1) {
      // 分片 MP4：83 分钟也能做，因为内存只跟一片有关
      items = await transcribeFragments(buf, plan, prior, myToken);
    } else {
      // 整段 PCM：小文件走这条（解码一次）；大文件会在估算后被拒
      items = await transcribeWholeFile(buf, prior, myToken);
    }

    // 被取消：把已经转好的部分留下，状态收尾
    if (myToken !== ingestToken) {
    // 取消也算一份成果：已转好的句子同样入库（否则这次提取白跑）
    if (items.length) waitSaveDoc(items);

      state.segments = items;
      state.diag.ingesting = false;
      state.diag.ingestPhase = 'cancelled';
      state.status = 'stopped';
      state.stoppedAt = Date.now();
      await saveState();
      return;
    }

    if (!items.length) throw new Error('没有识别出任何内容（可能整段都是音乐）');

    state.segments = items;

    // 自动存进「字幕库」：下次打开同一个视频就不用重新提取
    waitSaveDoc(items);
    state.status = 'stopped';
    state.stoppedAt = Date.now();
    state.diag.ingesting = false;
    state.diag.ingestPhase = 'done';
    state.diag.ingestMs = Date.now() - t0;
    await saveState();

    /* --- 4. 顺手整段纠错 --- */
    const correction = await handleCorrectAll().catch((err) => ({ ok: false, error: String(err) }));
    state.diag.ingestCorrection = correction?.ok
      ? { changed: correction.changed, total: correction.corrected }
      : { error: correction?.error || '纠错未执行' };
    await saveState();
  }
}

/**
 * 从"播放器镜像下来的字节"整段提取。
 *
 * 为什么需要这条路：抖音这类站点，音轨地址既不在 DOM 也不在 JSON；
 * 观察网络请求又会拿到别的视频（预加载）。唯一确定是当前视频的数据，
 * 就是播放器 appendBuffer 进去的那份字节（见 content/ms-hook.js）。
 *
 * 这里只负责：base64 → ArrayBuffer → 复用 ingestBuffer 的公共流程。
 */
function startMirrorIngest(base64, videoKey, expectDurationMs = 0, mime = '') {
  if (!base64) return { ok: false, error: '没有镜像数据' };
  if (state?.diag?.ingesting) return { ok: false, error: '正在整段提取中，等它跑完再点' };
  if (!settings.apiKey) return { ok: false, error: '缺少 API Key' };

  let bytes;
  try {
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (err) {
    return { ok: false, error: `镜像数据解码失败：${err?.message || err}` };
  }

  // 走和 startIngest 一样的会话初始化
  const started = beginIngestSession(videoKey || `mirror:${Date.now()}`, expectDurationMs);
  if (!started.ok) return started;

  state.diag.source = 'mirror';
  state.diag.ingestMime = mime;
  saveState();

  const myToken = ++ingestToken;
  ingestBuffer(bytes.buffer, myToken, Date.now()).catch(async (err) => {
    if (state) {
      state.diag.ingesting = false;
      state.diag.ingestPhase = 'error';
      state.diag.ingestError = String(err?.message || err).slice(0, 300);
      if (state.status === 'processing') state.status = 'stopped';
      state.stoppedAt = state.stoppedAt || Date.now();
      await saveState().catch(() => {});
    }
  });

  return { ok: true, started: true, bytes: bytes.length };
}

async function handleRefine() {
  if (!state) return { ok: false, error: '还没有会话' };
  if (state.diag?.refining) return { ok: false, error: '正在精校中' };

  const name = state.diag?.audioFile;
  if (!name) {
    return { ok: false, error: '这次没有保存音频，无法精校（开始录制前要勾「同时保存音频」）' };
  }
  if (!settings.apiKey) return { ok: false, error: '缺少 API Key' };

  let file;
  try {
    file = await readAudioFile(name);
  } catch (err) {
    return { ok: false, error: `读取音频失败：${err?.message || err}` };
  }

  let parsed;
  try {
    parsed = wavToSamples(await file.arrayBuffer());
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }

  let samples = parsed.samples;
  if (parsed.rate !== TARGET_RATE) samples = resampleBox(samples, parsed.rate, TARGET_RATE);

  state.diag.refining = true;
  state.diag.refineDone = 0;
  await saveState();

  let refined;
  try {
    refined = await transcribeWindowed(samples, {
      retryBudget: Number.isFinite(settings.splitRetryBudget) ? settings.splitRetryBudget : 24,
      onProgress: async (count) => {
        state.diag.refineDone = count;
        await saveState();
      }
    });
  } catch (err) {
    // 精校失败：保留原稿，只报错（绝不半途替换掉可用稿）
    if (state) {
      state.diag.refining = false;
      state.diag.refineError = String(err?.message || err);
      await saveState();
    }
    return { ok: false, error: `精校失败：${err?.message || err}（原稿保留）` };
  }

  // 原子替换：**所有分段都拿到非空文本**才替换；
  // 否则说明这次跑得不完整，保留原稿更安全（朋友版的同款策略）。
  const usable = (refined || []).filter((s) => s && s.text && String(s.text).trim());
  const before = (state.segments || []).filter((s) => s && s.text).length;
  if (!usable.length) {
    if (state) {
      state.diag.refining = false;
      await saveState();
    }
    return { ok: false, error: '精校没有产出可用句子（原稿保留）' };
  }
  if (usable.length < Math.max(1, Math.floor(before * 0.6))) {
    if (state) {
      state.diag.refining = false;
      state.diag.refineError = `只产出 ${usable.length} 句（原本 ${before} 句）`;
      await saveState();
    }
    return { ok: false, error: `精校只产出 ${usable.length} 句（原本 ${before} 句），疑似不完整，已保留原稿` };
  }

  state.segments = refined;
  state.refined = true;
  state.diag.refining = false;
  await saveState();

  // 顺手做一遍整段纠错（这一步能吃掉的错最多）
  const correction = await handleCorrectAll();

  return {
    ok: true,
    segments: refined.length,
    correction: correction?.ok ? { changed: correction.changed, corrected: correction.corrected } : null,
    correctionError: correction?.ok ? null : correction?.error || null
  };
}

/**
 * 整段纠错：把已识别的句子连同术语表交给对话模型，只改错字、不动时间戳。
 * 分批是为了不超出模型上下文；每批 40 句，实测一批约 3 秒。
 */
async function handleCorrectAll() {
  if (!state) return { ok: false, error: '还没有会话' };
  if (!settings.apiKey) return { ok: false, error: '缺少 API Key' };

  const items = (state.segments || []).filter((s) => s.status === 'done' && s.text);
  if (!items.length) return { ok: false, error: '还没有可校正的句子' };

  const glossary = glossaryOf();
  let changed = 0;
  let corrected = 0;

  for (let i = 0; i < items.length; i += CORRECT_BATCH) {
    const batch = items.slice(i, i + CORRECT_BATCH);
    const lines = batch.map((s) => ({ time: fmtMmSs(s.startMs || 0), text: s.text }));

    let content;
    try {
      content = await callChat(buildCorrectionMessages(lines, glossary));
    } catch (err) {
      return { ok: false, error: String(err?.message || err), changed, corrected };
    }

    const parsed = parseCorrectionResponse(content);

    for (let k = 0; k < batch.length; k++) {
      const item = batch[k];
      let next = null;

      if (parsed.length === batch.length) {
        // 行数一致：按顺序对应最稳（时间戳可能撞车）
        next = parsed[k].text;
      } else {
        const hit = parsed.find((p) => p.time === fmtMmSs(item.startMs || 0));
        if (hit) next = hit.text;
      }
      if (!next) continue;

      const clean = finalize(next);
      if (clean && clean !== item.text) {
        item.text = clean;
        changed += 1;
      }
      item.corrected = true;
      corrected += 1;
    }

    await saveState();
  }

  return { ok: true, changed, corrected, model: settings.correctModel || DEFAULTS.correctModel };
}

/**
 * 调用硅基流动语音转文字接口。
 * 文档：POST https://api.siliconflow.cn/v1/audio/transcriptions
 *   - multipart/form-data
 *   - file: 音频文件（≤ 50MB，时长 ≤ 1 小时）
 *   - model: 模型名
 *   - 返回 { "text": "..." }
 */
/**
 * 带截止时间的请求：连接和读正文共用同一个 deadline。
 *
 * 之前只靠 fetch 自身（其实没有超时）：响应头回来了、正文一直不来时，
 * 串行上传队列会被这一个请求永久堵住，表现是卡住不动且没有任何报错。
 * 识别 / 翻译 / 对话三处都复用它。
 */
async function requestText(url, options, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text, retryAfter: response.headers?.get?.('retry-after') || '' };
  } catch (err) {
    if (controller.signal.aborted) throw new Error('接口请求超时（网络太慢或服务无响应），稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callTranscribe(wavBlob, index) {
  const url = joinUrl(settings.baseUrl, '/audio/transcriptions');
  const startedAt = Date.now();

  for (let attempt = 1; attempt <= 3; attempt++) {
    const form = new FormData();
    form.append('file', wavBlob, `segment-${String(index).padStart(3, '0')}.wav`);
    form.append('model', settings.model || DEFAULTS.model);

    let res;
    try {
      // 实时预览（index < 0）要快；正式稿给足时间
      const budget = index < 0 ? 12000 : 45000;
      res = await requestText(
        url,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${settings.apiKey}` },
          body: form
        },
        budget
      );
    } catch (err) {
      if (attempt === 3) throw new Error(`网络请求失败：${err?.message || err}`);
      await sleep(1200 * attempt);
      continue;
    }

    if (res.ok) {
      const text = res.text;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        // 有些兼容实现会直接返回纯文本
        return text.trim();
      }
      if (state) state.diag.lastUploadMs = Date.now() - startedAt;
      return String(parsed?.text ?? parsed?.data?.text ?? '').trim();
    }

    // requestText 已经把正文读成字符串了（res.text 是 string，不是函数）。
    // 之前这里还留着 res.text()，一遇到 4xx/5xx 就抛 "res.text is not a function"，
    // 把真正的错误（比如 429 限流）盖掉了，还让重试逻辑走不到（真机踩过）。
    const body = typeof res.text === 'string' ? res.text : '';

    if (res.status === 401 || res.status === 403) {
      throw new Error(`API Key 无效或没有该模型权限（HTTP ${res.status}）：${body.slice(0, 200)}`);
    }
    if (res.status === 404) {
      throw new Error(`接口或模型不存在（HTTP 404），检查"接口地址"和"模型名"：${body.slice(0, 200)}`);
    }
    if (res.status === 400) {
      // 实测：音频为空或极短时，Qwen3-ASR 返回 400 且响应体是空的
      throw new Error(
        `请求被拒绝（HTTP 400）：这一段音频可能太短或全是静音${body ? `：${body.slice(0, 200)}` : ''}`
      );
    }
    if (res.status === 413) {
      throw new Error('音频太大被拒绝（HTTP 413），把"每段秒数"调小一些。');
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      // 429 是限流：长视频连续发几百个请求很容易撞上，退避要长一点；
      // 接口给了 Retry-After 就听它的。5xx 是服务端抖动，短退避即可。
      const ra = Number(res.retryAfter);
      const waitMs =
        Number.isFinite(ra) && ra > 0
          ? Math.min(60000, ra * 1000)
          : res.status === 429
            ? 5000 * attempt
            : 1500 * attempt;
      await sleep(waitMs);
      continue;
    }
    throw new Error(`HTTP ${res.status}：${body.slice(0, 300)}`);
  }
  throw new Error('重试 3 次仍然失败。');
}

/** 录音块（webm/opus）→ 16k 单声道 Float32 采样 */
async function blobToSamples(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = getDecodeContext();
  // decodeAudioData 不需要 context 处于 running 状态（纯离线解码），不受自动播放策略影响
  const audioBuffer = await ctx.decodeAudioData(arrayBuffer);

  if (state) {
    state.diag.sourceSampleRate = audioBuffer.sampleRate;
    state.diag.channels = audioBuffer.numberOfChannels;
  }

  const mono = mixToMono(audioBuffer);
  return resampleBox(mono, audioBuffer.sampleRate, TARGET_RATE);
}

/* ---------------------------- 停止 ---------------------------- */

function releaseStream() {
  if (monitorCtx) {
    try {
      monitorCtx.close();
    } catch {
      /* ignore */
    }
    monitorCtx = null;
  }
  if (monitorEl) {
    try {
      monitorEl.pause();
      monitorEl.srcObject = null;
      monitorEl.remove();
    } catch {
      /* ignore */
    }
    monitorEl = null;
  }
  if (stream) {
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    stream = null;
  }
}

async function stopInternal(reason) {
  clearTimeout(segTimer);
  segTimer = null;

  const wasActive = !!state && (state.status === 'recording' || state.status === 'starting');
  if (!state) {
    releaseStream();
    return { ok: true };
  }

  if (wasActive) state.status = 'stopping';
  await saveState();

  // 实时通路：把最后没说完的半句收尾
  if (segmenter) {
    try {
      // 先让 worklet 把不满一块的尾巴吐出来（否则最后一个字会被截掉），再收尾分段器
    try {
      pcmNode?.port?.postMessage('flush');
      await Promise.race([pcmFlushPromise || Promise.resolve(), new Promise((r) => setTimeout(r, 300))]);
    } catch {
      /* 拿不到就算了，别阻塞停止流程 */
    }

    for (const seg of segmenter.flush()) enqueuePcmSegment(seg);
    } catch {
      /* ignore */
    }
  }

  // 音频文件收尾：等写完，再回填 WAV 头里的长度
  if (audioWriter) {
    try {
      await audioChain;
      const info = await audioWriter.close();
      if (state) {
        state.diag.audioBytes = info.bytes;
        state.diag.audioMs = info.durationMs;
      }
    } catch (err) {
      if (state) state.diag.saveAudioError = String(err?.message || err).slice(0, 160);
    }
    audioWriter = null;
  }

  releasePcm();

  // 停 recorder 会触发 onstop → 最后一段照样入队上传
  if (recorder && recorder.state !== 'inactive') {
    try {
      recorder.stop();
    } catch {
      /* ignore */
    }
  }
  recorder = null;

  releaseStream();

  state.status = 'stopped';
  state.stoppedAt = Date.now();
  state.partial = null;
  if (reason) state.stopReason = reason;
  await saveState();

  scheduleCloseWhenIdle();
  return { ok: true };
}

/**
 * 停止后不立刻销毁 offscreen：还有片段在排队上传。
 * 队列清空后主动请 Service Worker 关掉这个文档（offscreen 自己调不了 chrome.offscreen）。
 */
function scheduleCloseWhenIdle() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(async () => {
    if (!state || state.status !== 'stopped') return;
    if (state.pending > 0) {
      scheduleCloseWhenIdle();
      return;
    }
    await notifySw({ type: 'CLOSE_OFFSCREEN' });
  }, 60000);
}

/* ---------------------------- 状态上报 ---------------------------- */

function getPublicState() {
  // 只回传内部状态，运行时长由 popup 根据 startedAt 自己算，避免每帧写 storage
  return state ? { ...state } : null;
}

/* ---------------------------- 消息入口 ---------------------------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || msg.target !== 'offscreen') return false;

  (async () => {
    try {
      switch (msg.type) {
        case 'PING':
          sendResponse({ ok: true, busy: !!state && state.status === 'recording' });
          break;

        case 'START':
          sendResponse(await handleStart(msg));
          break;

        case 'STOP':
          sendResponse(await stopInternal('用户手动停止'));
          break;

        case 'GET_STATE':
          sendResponse({ ok: true, state: getPublicState() });
          break;

        case 'RESTORE_STATE': {
          // 文档被回收后重建时，靠这条消息把会话和设置救回来
          if (!state && msg.state) state = msg.state;
          if (msg.settings) {
            settings = { ...DEFAULTS, ...msg.settings };
            settings.segmentSeconds = clampSegment(settings.segmentSeconds);
          }
          sendResponse({ ok: true, restored: !!state });
          break;
        }

        case 'CORRECT_ALL':
          sendResponse(await handleCorrectAll());
          // 如果这个文档只是为了纠错才被重建的，用完还给它安排回收
          if (state?.status === 'stopped') scheduleCloseWhenIdle();
          break;

        case 'REFINE':
          sendResponse(await handleRefine());
          break;

        case 'TRANSLATE_ALL':
          sendResponse(await handleTranslateAll());
          break;

        case 'TRANSLATE_CANCEL':
          sendResponse(cancelTranslate());
          break;

        case 'INGEST_CANCEL':
          sendResponse(cancelIngest());
          break;

        case 'INGEST_URL':
          // 直链整段提取：立刻返回，进度靠 state.diag 推给弹窗
          sendResponse(startIngest(msg.url, msg.videoKey, msg.maxMinutes || 0, msg.expectDurationMs || 0));
          break;

        case 'INGEST_MIRROR':
          // 从播放器镜像下来的字节（blob: 站点唯一可靠的路）：
          // 直接解码这份音频，不经过任何 URL
          sendResponse(
            startMirrorIngest(msg.base64 || '', msg.videoKey || '', msg.expectDurationMs || 0, msg.mime || '')
          );
          break;

        case 'VAD_SELFTEST':
          sendResponse(await handleVadSelftest());
          break;

        case 'RESET':
          await stopInternal('重置');
          state = null;
          await notifySw({ type: 'STATE_CLEAR' });
          sendResponse({ ok: true });
          break;

        default:
          sendResponse({ ok: false, error: `未知消息类型：${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});

/* 这个文档没有 chrome.storage，设置一律由 popup 在 START 时带进来 */


















