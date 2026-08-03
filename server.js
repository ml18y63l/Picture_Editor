/**
 * 万相大模型图片生成与编辑 - 后端服务
 *
 * 支持的 API 模式：
 *   - wan2.7-image-pro / wan2.7-image （同步）
 *   - wan2.6-image                   （同步/异步）
 *
 * 使用方式：
 *   1. 将 DASHSCOPE_API_KEY 写入同目录 .env.json 或设为环境变量
 *   2. npm install && npm start
 *   3. 浏览器访问 http://localhost:3000
 */

const express = require('express');
const multer  = require('multer');
const fetch   = require('node-fetch');
const fs      = require('fs');
const path    = require('path');
let HttpsProxyAgent;
try { ({ HttpsProxyAgent } = require('https-proxy-agent')); } catch (_) { HttpsProxyAgent = null; }

/* ------------------------------------------------------------------ */
/*  proxiedFetch：对外请求统一走代理（若已配置）                          */
/*  Clash/V2Ray 等的系统代理对 node-fetch 无效，需显式注入 agent         */
/* ------------------------------------------------------------------ */
function proxiedFetch(url, opts = {}) {
  if (PROXY_URL && HttpsProxyAgent) {
    opts = { ...opts, agent: new HttpsProxyAgent(PROXY_URL) };
  }
  return fetch(url, opts);
}

/* ------------------------------------------------------------------ */
/*  配置（API Key + 保存路径，持久化到 config.json）                     */
/* ------------------------------------------------------------------ */

const PORT = 3000;

const configPath = path.join(__dirname, 'config.json');
const envPath    = path.join(__dirname, '.env.json');

// config.json 结构：{ apiKey, googleApiKey, openaiKey, openaiBaseUrl, chiplingoKey, chiplingoBaseUrl, proxyUrl, savePath }
function loadConfig() {
  let cfg = {};
  if (fs.existsSync(configPath)) {
    try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8')); } catch (_) {}
  }
  // 兼容旧版：从 .env.json 迁移 API Key
  if (!cfg.apiKey && fs.existsSync(envPath)) {
    try { cfg.apiKey = JSON.parse(fs.readFileSync(envPath, 'utf-8')).DASHSCOPE_API_KEY || ''; } catch (_) {}
  }
  if (!cfg.apiKey) cfg.apiKey = process.env.DASHSCOPE_API_KEY || '';
  if (!cfg.googleApiKey) cfg.googleApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  if (!cfg.openaiKey) cfg.openaiKey = process.env.OPENAI_API_KEY || '';
  if (!cfg.openaiBaseUrl) cfg.openaiBaseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  if (!cfg.chiplingoKey) cfg.chiplingoKey = process.env.CHIPLINGO_API_KEY || '';
  if (!cfg.chiplingoBaseUrl) cfg.chiplingoBaseUrl = process.env.CHIPLINGO_BASE_URL || '';
  // 代理：优先 config，其次环境变量 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY
  if (!cfg.proxyUrl) cfg.proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || '';
  if (!cfg.savePath) cfg.savePath = '';
  return cfg;
}

let CONFIG = loadConfig();
let API_KEY = CONFIG.apiKey || '';
let GOOGLE_KEY = CONFIG.googleApiKey || '';
let OPENAI_KEY = CONFIG.openaiKey || '';
let OPENAI_BASE = (CONFIG.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
let CHIPLINGO_KEY = CONFIG.chiplingoKey || '';
let CHIPLINGO_BASE = (CONFIG.chiplingoBaseUrl || '').replace(/\/+$/, '');
let PROXY_URL = CONFIG.proxyUrl || '';

// 用户保存路径（空则使用默认 output 目录）
function getSavePath() {
  return (CONFIG.savePath && CONFIG.savePath.trim()) || path.join(__dirname, 'output');
}
// 确保保存目录存在
function ensureSaveDir() {
  const dir = getSavePath();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const BASE_URL = 'https://dashscope.aliyuncs.com/api/v1';

// 同步接口
const SYNC_URL  = `${BASE_URL}/services/aigc/multimodal-generation/generation`;
// 异步接口（创建任务 / 查询任务）
const ASYNC_URL = `${BASE_URL}/services/aigc/image-generation/generation`;
const TASK_URL  = `${BASE_URL}/tasks`;

/* ------------------------------------------------------------------ */
/*  Express 初始化                                                     */
/* ------------------------------------------------------------------ */

const app = express();
app.use(express.json({ limit: '50mb' }));

// 静态文件
app.use(express.static(path.join(__dirname, 'public')));

// /files 动态指向用户保存目录（配置变更时重新挂载）
let filesMount = express.static(getSavePath());
app.use('/files', (req, res, next) => filesMount(req, res, next));

function remountFiles() {
  ensureSaveDir();
  filesMount = express.static(getSavePath());
}

// 默认 output 目录（向后兼容旧的结果链接 /output/...）
const outputDir = path.join(__dirname, 'output');
if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
app.use('/output', express.static(outputDir));

// 启动时确保保存目录存在
ensureSaveDir();

// multer 用于上传图片（内存模式）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 } // 20MB
});

/* ------------------------------------------------------------------ */
/*  辅助：构建请求体                                                     */
/* ------------------------------------------------------------------ */

function buildRequestBody(mode, model, prompt, imagesBase64, options) {
  const content = [];

  // 文本提示词放在最前面（某些模式要求）
  if (prompt) {
    content.push({ text: prompt });
  }

  // 添加图片
  if (imagesBase64 && imagesBase64.length > 0) {
    for (const img of imagesBase64) {
      content.push({ image: img });
    }
  }

  const messages = [{ role: 'user', content }];

  const parameters = {
    n: options.n || 1,
    size: options.size || '2K',
    watermark: false,
  };

  // wan2.7 组图模式
  if (mode === 'sequential') {
    parameters.enable_sequential = true;
  }

  // wan2.7 思考模式（仅文生图时有效）
  if (options.thinking_mode !== undefined) {
    parameters.thinking_mode = options.thinking_mode;
  }

  // wan2.6 特有参数
  if (model === 'wan2.6-image') {
    if (mode === 'interleave') {
      parameters.enable_interleave = true;
      if (options.max_images) parameters.max_images = options.max_images;
    } else {
      parameters.enable_interleave = false;
      if (options.prompt_extend !== undefined) parameters.prompt_extend = options.prompt_extend;
    }
  }

  // 反向提示词
  if (options.negative_prompt) {
    parameters.negative_prompt = options.negative_prompt;
  }

  // bbox_list（交互式编辑）
  if (options.bbox_list) {
    parameters.bbox_list = options.bbox_list;
  }

  // 颜色调色板
  if (options.color_palette) {
    parameters.color_palette = options.color_palette;
  }

  // 随机种子
  if (options.seed !== undefined && options.seed !== null) {
    parameters.seed = options.seed;
  }

  return { model, input: { messages }, parameters };
}

/* ------------------------------------------------------------------ */
/*  辅助：轮询异步任务                                                   */
/* ------------------------------------------------------------------ */

async function pollTask(taskId, maxRetries = 120, interval = 5000) {
  for (let i = 0; i < maxRetries; i++) {
    await new Promise(r => setTimeout(r, interval));

    const resp = await proxiedFetch(`${TASK_URL}/${taskId}`, {
      headers: { 'Authorization': `Bearer ${API_KEY}` }
    });
    const data = await resp.json();

    const status = data.output?.task_status;
    if (status === 'SUCCEEDED') return data;
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      throw new Error(data.message || `Task failed: ${status}`);
    }
    // PENDING / RUNNING → 继续轮询
  }
  throw new Error('Task timed out');
}

/* ------------------------------------------------------------------ */
/*  辅助：下载图片到本地并返回本地路径                                     */
/* ------------------------------------------------------------------ */

async function downloadImage(imageUrl, index) {
  try {
    const resp = await proxiedFetch(imageUrl);
    if (!resp.ok) throw new Error(`Download failed: ${resp.status}`);
    const buffer = await resp.buffer();
    const dir = ensureSaveDir();
    const filename = `result_${Date.now()}_${index}.png`;
    fs.writeFileSync(path.join(dir, filename), buffer);
    return `/files/${filename}`;
  } catch (e) {
    console.error('Download failed:', e.message);
    return null;
  }
}

// 保存 base64 图片到本地，返回 /files/ 路径
async function saveBase64Image(b64Data, mimeType, index) {
  try {
    const buffer = Buffer.from(b64Data, 'base64');
    const ext = (mimeType || 'image/png').includes('jpeg') || (mimeType || '').includes('jpg') ? '.jpg' : '.png';
    const dir = ensureSaveDir();
    const filename = `gemini_${Date.now()}_${index}${ext}`;
    fs.writeFileSync(path.join(dir, filename), buffer);
    return `/files/${filename}`;
  } catch (e) {
    console.error('Save base64 failed:', e.message);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  历史元数据（提示词等）—— 持久化到保存目录下的 history.json          */
/*  结构：{ "<图片文件名>": { prompt, model, mode, provider, date } }   */
/* ------------------------------------------------------------------ */

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];

function historyMetaPath() { return path.join(ensureSaveDir(), 'history.json'); }

function loadHistoryMeta() {
  try {
    const p = historyMetaPath();
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8')) || {};
  } catch (_) {}
  return {};
}

function saveHistoryMeta(map) {
  try {
    fs.writeFileSync(historyMetaPath(), JSON.stringify(map, null, 2));
  } catch (e) {
    console.error('Save history meta failed:', e.message);
  }
}

// 为一张已保存的图片记录元数据；localPath 形如 /files/xxx.png
function recordImageMeta(localPath, meta) {
  if (!localPath) return;
  const filename = path.basename(localPath);
  if (!IMAGE_EXTS.includes(path.extname(filename).toLowerCase())) return;
  const map = loadHistoryMeta();
  map[filename] = { ...map[filename], ...meta, date: meta.date || new Date().toISOString() };
  saveHistoryMeta(map);
}

// 从 localPath 提取文件名
function filenameFromLocalPath(localPath) {
  if (!localPath) return '';
  return path.basename(localPath);
}

// 批量记录一组结果图的元数据（提示词等）
function recordImagesMeta(images, meta) {
  if (!images || !images.length) return;
  for (const im of images) {
    recordImageMeta(im.localPath, meta);
  }
}

/* ------------------------------------------------------------------ */
/*  Gemini (Google) 图像生成                                            */
/* ------------------------------------------------------------------ */

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

// 将输入图片标准化为 {type:'image', data, mime_type}（支持 data URL 与 http URL）
async function normalizeImagesForGemini(imagesBase64) {
  const out = [];
  for (const raw of imagesBase64) {
    if (typeof raw !== 'string') continue;
    if (raw.startsWith('data:')) {
      const m = raw.match(/^data:([^;]+);base64,(.*)$/s);
      if (m) out.push({ type: 'image', mime_type: m[1] || 'image/png', data: m[2] });
    } else if (raw.startsWith('http')) {
      try {
        const resp = await proxiedFetch(raw);
        const buf = await resp.buffer();
        out.push({ type: 'image', mime_type: resp.headers.get('content-type') || 'image/png', data: buf.toString('base64') });
      } catch (e) {
        console.log('[GEMINI] skip remote image (fetch failed):', e.message);
      }
    }
  }
  return out;
}

// 由尺寸字符串推导 Gemini 的 aspect_ratio + image_size
function geminiSizeParams(sizeStr) {
  const sizeMap = { '1K': '1K', '2K': '2K', '4K': '4K' };
  if (sizeMap[sizeStr]) return { aspect_ratio: '1:1', image_size: sizeStr };
  const m = String(sizeStr).match(/(\d+)\s*[*x]\s*(\d+)/i);
  if (m) {
    const w = +m[1], h = +m[2];
    const ratio = simplifyRatio(w, h);
    const maxDim = Math.max(w, h);
    let image_size = '1K';
    if (maxDim >= 3500) image_size = '4K';
    else if (maxDim >= 1800) image_size = '2K';
    return { aspect_ratio: ratio, image_size };
  }
  return { aspect_ratio: '1:1', image_size: '1K' };
}
function simplifyRatio(w, h) {
  const g = (a, b) => b ? g(b, a % b) : a;
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

// 从 Gemini 响应中稳健地提取所有图片（base64）与文本
function extractGeminiImages(data) {
  const images = []; // {data, mimeType}
  const texts  = [];
  const seen = new Set();

  const pushImage = (b64, mime) => {
    if (!b64 || seen.has(b64)) return;
    seen.add(b64);
    images.push({ data: b64, mimeType: mime || 'image/png' });
  };
  const pushText = (t) => { if (t) texts.push(t); };

  // 1) 便捷字段 output_image / outputImage
  const oi = data.output_image || data.outputImage;
  if (oi && oi.data) pushImage(oi.data, oi.mime_type || oi.mimeType);

  // 2) 遍历 steps
  const steps = data.steps || data.interactions || [];
  for (const step of steps) {
    const blocks = step.content || step.summary || [];
    for (const b of (Array.isArray(blocks) ? blocks : [])) {
      if (b.type === 'image' && b.data) {
        pushImage(b.data, b.mime_type || b.mimeType);
      } else if (b.type === 'text' && b.text) {
        pushText(b.text);
      }
    }
  }
  // 3) output_text / outputText
  const ot = data.output_text || data.outputText;
  if (ot && !texts.length) pushText(ot);

  return { images, texts };
}

// Gemini 生成主流程，返回 {images, texts, usage, requestId}
async function generateGemini(model, prompt, imagesBase64, options, mode) {
  const input = [];
  if (prompt) input.push({ type: 'text', text: prompt });
  const normImgs = await normalizeImagesForGemini(imagesBase64);
  for (const im of normImgs) input.push(im);

  const body = { model, input };

  // response_format
  const sp = geminiSizeParams(options.size || options.aspect_ratio || '1K');
  const aspect = options.aspect_ratio || sp.aspect_ratio;
  body.response_format = { type: 'image', aspect_ratio: aspect };
  // 0.5K 仅 3.1 Flash 支持；4K 仅文生图/编辑适用，这里统一按用户选择
  if (options.image_size) body.response_format.image_size = options.image_size;
  else if (sp.image_size) body.response_format.image_size = sp.image_size;

  // 思考级别（仅 3.1 Flash）
  if (options.thinking_level) {
    body.generation_config = { thinking_level: options.thinking_level };
  }

  console.log(`[GEMINI REQ] model=${model} images=${normImgs.length} aspect=${aspect} size=${body.response_format.image_size} prompt="${(prompt||'').substring(0,50)}..."`);

  const resp = await proxiedFetch(GEMINI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GOOGLE_KEY,
    },
    body: JSON.stringify(body),
  });

  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = {}; }

  if (!resp.ok) {
    const msg = data.error?.message || data.message || text.substring(0, 300);
    const err = new Error(`Gemini API error (${resp.status}): ${msg}`);
    err.code = data.error?.code || resp.status;
    throw err;
  }

  const { images: rawImages, texts } = extractGeminiImages(data);

  const images = [];
  let idx = 0;
  for (const im of rawImages) {
    const localPath = await saveBase64Image(im.data, im.mimeType, idx++);
    images.push({ url: localPath || '', localPath });
  }

  console.log(`[GEMINI DONE] ${images.length} image(s) generated`);

  return {
    images,
    texts,
    usage: { image_count: images.length },
    requestId: data.name || data.id || ''
  };
}

/* ------------------------------------------------------------------ */
/*  OpenAI 兼容图像生成（OpenAI / Chiplingo 共用）                       */
/* ------------------------------------------------------------------ */

// 由尺寸字符串推导 OpenAI 支持的 size（gpt-image-1: 1024x1024 / 1536x1024 / 1024x1536 / auto）
function openaiSize(sizeStr) {
  const s = String(sizeStr || '').toLowerCase();
  const map = { '1k': '1024x1024', '2k': '1024x1024', '4k': '1024x1024' };
  if (map[s]) return map[s];
  const m = String(sizeStr).match(/(\d+)\s*[*x]\s*(\d+)/i);
  if (m) {
    const w = +m[1], h = +m[2];
    const ratio = w / h;
    // 横图 3:2 / 16:9
    if (ratio >= 1.3) return '1536x1024';
    // 竖图 2:3 / 9:16
    if (ratio <= 0.77) return '1024x1536';
    return '1024x1024';
  }
  return '1024x1024';
}

// 构建 multipart/form-data（手写 boundary，避免额外依赖）
function buildMultipart(fields) {
  const boundary = '----WanxiangBoundary' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const f of fields) {
    parts.push(`--${boundary}\r\n`);
    if (f.filename) {
      parts.push(`Content-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\n`);
      parts.push(`Content-Type: ${f.contentType || 'application/octet-stream'}\r\n\r\n`);
      parts.push(f.value);          // Buffer
      parts.push('\r\n');
    } else {
      parts.push(`Content-Disposition: form-data; name="${f.name}"\r\n\r\n`);
      parts.push(`${f.value}\r\n`); // string
    }
  }
  parts.push(`--${boundary}--\r\n`);
  // 合并为 Buffer
  const buffers = parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'));
  return { body: Buffer.concat(buffers), contentType: `multipart/form-data; boundary=${boundary}` };
}

// 多格式图片提取：兼容 OpenAI images(data[]) / chat-completions(choices.message.content) / Gemini(candidates)
// 返回 [{b64?, url?, mime?}]
function handleOneUrl(u, out) {
  if (!u || typeof u !== 'string') return;
  if (u.startsWith('data:')) {
    const m = u.match(/^data:([^;]+);base64,(.*)$/s);
    if (m) out.push({ b64: m[2], mime: m[1] || 'image/png' });
  } else if (/^https?:\/\//i.test(u)) {
    out.push({ url: u });
  }
}
function extractTextUrls(t, out) {
  if (typeof t !== 'string') return;
  let m;
  // 1) markdown 图片 ![alt](url) —— 任意 URL（含无扩展名的，如 pollinations.ai）
  const reMd = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  while ((m = reMd.exec(t)) !== null) handleOneUrl(m[1], out);
  // 2) data: base64 图片
  const reData = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;
  while ((m = reData.exec(t)) !== null) handleOneUrl(m[0], out);
  // 3) 裸 URL 图片（需图片后缀）
  const reUrl = /(https?:\/\/[^\s)"']+?\.(?:png|jpe?g|webp|bmp|gif))/gi;
  while ((m = reUrl.exec(t)) !== null) handleOneUrl(m[0], out);
}
function extractAnyImages(data) {
  const out = [];
  // 1) OpenAI images 响应：data[]
  for (const it of (data.data || [])) {
    if (it.b64_json) out.push({ b64: it.b64_json, mime: 'image/png' });
    else if (it.url) handleOneUrl(it.url, out);
  }
  // 2) chat-completions 响应：choices[].message.content（数组或字符串）
  for (const ch of (data.choices || [])) {
    const content = ch?.message?.content ?? ch?.delta?.content;
    if (Array.isArray(content)) {
      for (const p of content) {
        if (!p) continue;
        if (p.type === 'text' && typeof p.text === 'string') extractTextUrls(p.text, out);
        else if (p.image_url?.url) handleOneUrl(p.image_url.url, out);
        else if (p.image?.url) handleOneUrl(p.image.url, out);
        else if (p.output_image?.url) handleOneUrl(p.output_image.url, out);
        else if (p.image?.data) out.push({ b64: p.image.data, mime: p.image.mime_type || 'image/png' });
        else if (p.source?.data) out.push({ b64: p.source.data, mime: p.source.media_type || 'image/png' });
        else if (p.inline_data?.data) out.push({ b64: p.inline_data.data, mime: p.inline_data.mime_type || 'image/png' });
        else if (p.data && typeof p.type === 'string' && p.type.includes('image')) out.push({ b64: p.data, mime: p.mime_type || p.mimeType || 'image/png' });
        else if (typeof p === 'string') extractTextUrls(p, out);
      }
    } else if (typeof content === 'string') {
      extractTextUrls(content, out);
    }
  }
  // 3) Gemini 原生响应：candidates[].content.parts[]
  for (const cand of (data.candidates || [])) {
    for (const p of (cand?.content?.parts || [])) {
      if (p.inlineData?.data) out.push({ b64: p.inlineData.data, mime: p.inlineData.mimeType || 'image/png' });
      else if (p.inline_data?.data) out.push({ b64: p.inline_data.data, mime: p.inline_data.mime_type || 'image/png' });
      else if (p.fileData?.fileUri) handleOneUrl(p.fileData.fileUri, out);
      else if (typeof p.text === 'string') extractTextUrls(p.text, out);
    }
  }
  return out;
}

// OpenAI 兼容图像生成主流程（OpenAI / Chiplingo 共用），返回 {images, texts, usage, requestId}
// useProxy: 是否走全局代理（海外=true；国内如 Chiplingo=false 直连）
// api: 'images' 走 /images/generations(edits)；'chat' 走 /chat/completions（对话型多模态模型）
async function generateOpenAICompatible({ key, baseUrl, label, model, prompt, imagesBase64, options, mode, useProxy = true, api = 'images' }) {
  const n = Math.min(Math.max(parseInt(options.n) || 1, 1), 10);
  const size = openaiSize(options.size);
  const doFetch = useProxy ? proxiedFetch : fetch;   // 国内服务商绕过代理直连

  const hasInputImages = imagesBase64 && imagesBase64.length > 0;
  console.log(`[${label} REQ] model=${model} mode=${mode} n=${n} size=${size} proxy=${useProxy} images=${imagesBase64.length} prompt="${(prompt||'').substring(0,50)}..."`);

  // 构建请求（按 base 派生端点），返回 { rawFetch, apiEndpoint }
  async function buildRequest(base) {
    if (api === 'chat') {
      // 对话型多模态模型：/chat/completions
      const contentParts = [];
      if (prompt) contentParts.push({ type: 'text', text: prompt });
      for (const img of imagesBase64) contentParts.push({ type: 'image_url', image_url: { url: img } });
      const body = {
        model,
        messages: [{ role: 'user', content: contentParts.length === 1 && contentParts[0].type === 'text' ? prompt : contentParts }],
        stream: false,
      };
      const apiEndpoint = `${base}/chat/completions`;
      return { rawFetch: doFetch(apiEndpoint, { method: 'POST', headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), apiEndpoint };
    } else if (hasInputImages) {
      // 图像编辑：/images/edits (multipart)
      const fields = [
        { name: 'model', value: model },
        { name: 'prompt', value: prompt || '' },
        { name: 'n', value: String(n) },
        { name: 'size', value: size },
      ];
      const raw0 = imagesBase64[0];
      let b64 = raw0, mime = 'image/png';
      if (typeof raw0 === 'string') {
        if (raw0.startsWith('data:')) {
          const mm = raw0.match(/^data:([^;]+);base64,(.*)$/s);
          if (mm) { mime = mm[1]; b64 = mm[2]; }
        } else if (raw0.startsWith('http')) {
          const r = await doFetch(raw0);
          const buf = await r.buffer();
          b64 = buf.toString('base64');
          mime = r.headers.get('content-type') || 'image/png';
        }
      }
      fields.push({ name: 'image', filename: 'input.png', contentType: 'image/png', value: Buffer.from(b64, 'base64') });
      const { body, contentType } = buildMultipart(fields);
      const apiEndpoint = `${base}/images/edits`;
      return { rawFetch: doFetch(apiEndpoint, { method: 'POST', headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': contentType }, body }), apiEndpoint };
    } else {
      // 文生图：/images/generations (JSON)
      const body = { model, prompt: prompt || '', n, size };
      if (options.quality) body.quality = options.quality;
      const apiEndpoint = `${base}/images/generations`;
      return { rawFetch: doFetch(apiEndpoint, { method: 'POST', headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), apiEndpoint };
    }
  }

  async function fire(rawFetchP) {
    try { return await rawFetchP; }
    catch (netErr) {
      const reason = netErr.message || String(netErr);
      console.error(`[${label} NET ERROR] ${reason}`, netErr.code || '');
      const friendly = `无法连接到 ${label} 接口：${reason}。\n请检查「设置」中的接口地址（Base URL）是否正确，以及网络代理是否可用。`;
      const err = new Error(friendly);
      err.code = netErr.code || 'NETWORK_ERROR';
      throw err;
    }
  }

  let { rawFetch, apiEndpoint } = await buildRequest(baseUrl);
  let resp = await fire(rawFetch);
  let text = await resp.text();

  // 自动重试：若响应是 HTML（说明 base 缺少 /v1 之类版本前缀），且 base 未含版本段，则用 /v1 重试一次
  const isHtml = /<html|<!doctype html/i.test(text) || (resp.headers.get('content-type') || '').includes('text/html');
  const hasVersionSeg = /\/v\d+(\/|$)/i.test(baseUrl);
  if (isHtml && !hasVersionSeg) {
    const retryBase = `${baseUrl}/v1`;
    console.log(`[${label}] HTML response detected, retrying with ${retryBase}`);
    ({ rawFetch, apiEndpoint } = await buildRequest(retryBase));
    resp = await fire(rawFetch);
    text = await resp.text();
  }

  let data;
  try { data = JSON.parse(text); } catch (_) { data = {}; }

  if (!resp.ok) {
    const msg = data.error?.message || data.message || text.substring(0, 300);
    const err = new Error(`${label} API error (${resp.status}): ${msg}`);
    err.code = data.error?.code || resp.status;
    throw err;
  }

  // 多格式提取图片（兼容 images / chat-completions / Gemini 响应）
  const extracted = extractAnyImages(data);
  const images = [];
  for (const ex of extracted) {
    let localPath = null, src = '';
    if (ex.b64) {
      localPath = await saveBase64Image(ex.b64, ex.mime || 'image/png', images.length);
      src = localPath || '';
    } else if (ex.url) {
      localPath = await downloadImage(ex.url, images.length);
      src = ex.url;
    }
    if (localPath || src) images.push({ url: src, localPath });
  }

  if (images.length === 0) {
    // 未提取到图片：打印原始响应前 1000 字符，便于排查格式
    console.log(`[${label} WARN] 0 images extracted. Raw response (first 1000 chars):`);
    console.log(text.substring(0, 1000));
    // 提取模型返回的文本（若有），给出有意义的错误而非“成功 0 张”
    let replyText = '';
    const ch0 = (data.choices || [])[0];
    const c = ch0?.message?.content;
    if (typeof c === 'string') replyText = c;
    else if (Array.isArray(c)) replyText = c.filter(p => typeof p?.text === 'string').map(p => p.text).join(' ');
    replyText = replyText.replace(/\s+/g, ' ').trim().substring(0, 180);
    const hint = replyText
      ? `模型未返回图片，回复：${replyText}`
      : '模型未返回图片。该模型可能不支持图像生成、拒绝了请求，或响应格式未识别。';
    const err = new Error(`${label}：${hint}`);
    err.code = 'NO_IMAGE';
    throw err;
  }
  console.log(`[${label} DONE] ${images.length} image(s) generated (${apiEndpoint})`);

  return {
    images,
    texts: [],
    usage: { image_count: images.length },
    requestId: data.id || ''
  };
}

// OpenAI（GPT-Image）
async function generateOpenAI(model, prompt, imagesBase64, options, mode) {
  return generateOpenAICompatible({
    key: OPENAI_KEY, baseUrl: OPENAI_BASE, label: 'OpenAI',
    model, prompt, imagesBase64, options, mode
  });
}

// Chiplingo（glm-image / cogview-4 / gpt-5.5 / claude-opus-4-8 / gemini-3.1-pro-preview）—— 国内服务，绕过代理直连
async function generateChiplingo(model, prompt, imagesBase64, options, mode) {
  if (!CHIPLINGO_BASE) {
    const err = new Error('Chiplingo 接口地址（Base URL）未配置，请在「设置」中填写。');
    err.code = 'NO_BASE_URL';
    throw err;
  }
  return generateOpenAICompatible({
    key: CHIPLINGO_KEY, baseUrl: CHIPLINGO_BASE, label: 'Chiplingo',
    model, prompt, imagesBase64, options, mode,
    api: options.modelApi || 'images',     // 由前端按模型类型传入：images | chat
    useProxy: false   // 国内服务不走代理，避免被海外节点 TLS 掐断
  });
}

/* ------------------------------------------------------------------ */
/*  路由：获取状态（API Key + 保存路径）                                 */
/* ------------------------------------------------------------------ */

app.get('/api/status', (req, res) => {
  res.json({
    configured: !!API_KEY,
    keyPreview: API_KEY ? API_KEY.substring(0, 8) + '...' : 'Not configured',
    googleConfigured: !!GOOGLE_KEY,
    googleKeyPreview: GOOGLE_KEY ? GOOGLE_KEY.substring(0, 8) + '...' : 'Not configured',
    openaiConfigured: !!OPENAI_KEY,
    openaiKeyPreview: OPENAI_KEY ? OPENAI_KEY.substring(0, 8) + '...' : 'Not configured',
    chiplingoConfigured: !!(CHIPLINGO_KEY && CHIPLINGO_BASE),
    chiplingoKeyPreview: CHIPLINGO_KEY ? CHIPLINGO_KEY.substring(0, 8) + '...' : 'Not configured',
    chiplingoBaseUrl: CHIPLINGO_BASE,
    proxyConfigured: !!PROXY_URL,
    proxyPreview: PROXY_URL || '',
    savePath: getSavePath(),
    savePathIsDefault: !CONFIG.savePath
  });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 API Key                                                  */
/* ------------------------------------------------------------------ */

app.post('/api/save-key', (req, res) => {
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(400).json({ error: 'Invalid API Key' });
  }
  API_KEY = apiKey.trim();
  CONFIG.apiKey = API_KEY;
  saveConfigFile();
  res.json({ success: true, keyPreview: API_KEY.substring(0, 8) + '...' });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 Google API Key                                           */
/* ------------------------------------------------------------------ */

app.post('/api/save-google-key', (req, res) => {
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(400).json({ error: 'Invalid API Key' });
  }
  GOOGLE_KEY = apiKey.trim();
  CONFIG.googleApiKey = GOOGLE_KEY;
  saveConfigFile();
  res.json({ success: true, keyPreview: GOOGLE_KEY.substring(0, 8) + '...' });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 OpenAI API Key                                          */
/* ------------------------------------------------------------------ */

app.post('/api/save-openai-key', (req, res) => {
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(400).json({ error: 'Invalid API Key' });
  }
  OPENAI_KEY = apiKey.trim();
  CONFIG.openaiKey = OPENAI_KEY;
  saveConfigFile();
  res.json({ success: true, keyPreview: OPENAI_KEY.substring(0, 8) + '...' });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 OpenAI 接口地址 (Base URL)                              */
/* ------------------------------------------------------------------ */

app.post('/api/save-openai-baseurl', (req, res) => {
  let { baseUrl } = req.body;
  if (typeof baseUrl !== 'string') {
    return res.status(400).json({ error: 'Invalid baseUrl' });
  }
  baseUrl = baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) baseUrl = 'https://api.openai.com/v1';
  OPENAI_BASE = baseUrl;
  CONFIG.openaiBaseUrl = baseUrl;
  saveConfigFile();
  res.json({ success: true, baseUrl });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 Chiplingo API Key                                        */
/* ------------------------------------------------------------------ */

app.post('/api/save-chiplingo-key', (req, res) => {
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(400).json({ error: 'Invalid API Key' });
  }
  CHIPLINGO_KEY = apiKey.trim();
  CONFIG.chiplingoKey = CHIPLINGO_KEY;
  saveConfigFile();
  res.json({ success: true, keyPreview: CHIPLINGO_KEY.substring(0, 8) + '...' });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 Chiplingo 接口地址 (Base URL)                            */
/* ------------------------------------------------------------------ */

app.post('/api/save-chiplingo-baseurl', (req, res) => {
  let { baseUrl } = req.body;
  if (typeof baseUrl !== 'string') {
    return res.status(400).json({ error: 'Invalid baseUrl' });
  }
  baseUrl = baseUrl.trim().replace(/\/+$/, '');
  CHIPLINGO_BASE = baseUrl;
  CONFIG.chiplingoBaseUrl = baseUrl;
  saveConfigFile();
  res.json({ success: true, baseUrl });
});

/* ------------------------------------------------------------------ */
/*  路由：保存 HTTP/HTTPS 代理地址（Clash / V2Ray 等）                   */
/* ------------------------------------------------------------------ */

app.post('/api/save-proxy', (req, res) => {
  let { proxyUrl } = req.body;
  if (typeof proxyUrl !== 'string') {
    return res.status(400).json({ error: 'Invalid proxyUrl' });
  }
  proxyUrl = proxyUrl.trim();
  PROXY_URL = proxyUrl;
  CONFIG.proxyUrl = proxyUrl;
  saveConfigFile();
  res.json({ success: true, proxyUrl, active: !!proxyUrl });
});

/* ------------------------------------------------------------------ */
/*  路由：配置（读取 / 更新保存路径）                                    */
/* ------------------------------------------------------------------ */

function saveConfigFile() {
  fs.writeFileSync(configPath, JSON.stringify({
    apiKey: CONFIG.apiKey || '',
    googleApiKey: CONFIG.googleApiKey || '',
    openaiKey: CONFIG.openaiKey || '',
    openaiBaseUrl: CONFIG.openaiBaseUrl || '',
    chiplingoKey: CONFIG.chiplingoKey || '',
    chiplingoBaseUrl: CONFIG.chiplingoBaseUrl || '',
    proxyUrl: CONFIG.proxyUrl || '',
    savePath: CONFIG.savePath || ''
  }, null, 2));
}

app.get('/api/config', (req, res) => {
  res.json({
    savePath: getSavePath(),
    savePathIsDefault: !CONFIG.savePath,
    defaultPath: path.join(__dirname, 'output'),
    openaiBaseUrl: OPENAI_BASE,
    chiplingoBaseUrl: CHIPLINGO_BASE,
    proxyUrl: PROXY_URL
  });
});

app.post('/api/config', (req, res) => {
  let { savePath } = req.body;
  if (typeof savePath !== 'string') {
    return res.status(400).json({ error: 'Invalid savePath' });
  }
  savePath = savePath.trim();
  // 空字符串 → 恢复默认
  if (savePath) {
    // 校验：尝试创建/访问目录
    try {
      fs.mkdirSync(savePath, { recursive: true });
      // 写权限测试
      fs.accessSync(savePath, fs.constants.W_OK);
    } catch (e) {
      return res.status(400).json({ error: `Cannot access directory: ${e.message}` });
    }
    CONFIG.savePath = savePath;
  } else {
    CONFIG.savePath = '';
  }
  saveConfigFile();
  remountFiles();
  res.json({ success: true, savePath: getSavePath(), savePathIsDefault: !CONFIG.savePath });
});

/* ------------------------------------------------------------------ */
/*  路由：历史图片（列出保存目录中的图片）                              */
/* ------------------------------------------------------------------ */

app.get('/api/history', (req, res) => {
  try {
    const dir = ensureSaveDir();
    let entries = [];
    const meta = loadHistoryMeta();
    const files = fs.readdirSync(dir);
    for (const name of files) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (!IMAGE_EXTS.includes(path.extname(name).toLowerCase())) continue;
        const m = meta[name] || {};
        entries.push({
          name,
          url: `/files/${encodeURIComponent(name)}`,
          size: stat.size,
          mtime: stat.mtimeMs,
          date: stat.mtime.toISOString(),
          prompt: m.prompt || '',
          model: m.model || '',
          mode: m.mode || '',
          provider: m.provider || '',
          hasPrompt: !!m.prompt
        });
      } catch (_) {}
    }
    // 按修改时间倒序（最新在前）
    entries.sort((a, b) => b.mtime - a.mtime);
    res.json({ items: entries, savePath: dir, count: entries.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ------------------------------------------------------------------ */
/*  路由：删除历史图片                                                  */
/* ------------------------------------------------------------------ */

app.delete('/api/history/:name', (req, res) => {
  const name = path.basename(decodeURIComponent(req.params.name));
  const dir = getSavePath();
  const full = path.join(dir, name);
  // 安全检查：必须位于保存目录内且是图片
  if (!full.startsWith(path.resolve(dir))) {
    return res.status(400).json({ error: 'Invalid path' });
  }
  if (!IMAGE_EXTS.includes(path.extname(name).toLowerCase())) {
    return res.status(400).json({ error: 'Not an image' });
  }
  if (!fs.existsSync(full)) {
    return res.status(404).json({ error: 'File not found' });
  }
  try {
    fs.unlinkSync(full);
    // 同步移除该图片的元数据（提示词等）
    const meta = loadHistoryMeta();
    if (meta[name]) { delete meta[name]; saveHistoryMeta(meta); }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ------------------------------------------------------------------ */
/*  路由：仅删除某张历史图片对应的提示词（保留图片）                      */
/* ------------------------------------------------------------------ */

app.delete('/api/history/:name/prompt', (req, res) => {
  const name = path.basename(decodeURIComponent(req.params.name));
  if (!IMAGE_EXTS.includes(path.extname(name).toLowerCase())) {
    return res.status(400).json({ error: 'Not an image' });
  }
  try {
    const meta = loadHistoryMeta();
    if (!meta[name] || !meta[name].prompt) {
      return res.status(404).json({ error: 'No prompt for this image' });
    }
    delete meta[name].prompt;
    if (Object.keys(meta[name]).length === 0) delete meta[name];
    saveHistoryMeta(meta);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ------------------------------------------------------------------ */
/*  路由：核心 - 图片生成 / 编辑                                         */
/* ------------------------------------------------------------------ */

app.post('/api/generate', upload.array('images', 9), async (req, res) => {
  try {
    // 解析表单字段
    const provider = req.body.provider || 'wanxiang';     // wanxiang | google | openai | chiplingo
    const mode     = req.body.mode || 'text2img';         // text2img | edit | sequential | interleave
    const defaultModel = provider === 'google'    ? 'gemini-3.1-flash-image'
                       : provider === 'openai'    ? 'gpt-image-1'
                       : provider === 'chiplingo' ? 'glm-image'
                       : 'wan2.7-image-pro';
    const model    = req.body.model || defaultModel;
    const prompt   = req.body.prompt || '';
    const options  = JSON.parse(req.body.options || '{}');

    // 服务商鉴权检查
    if (provider === 'google') {
      if (!GOOGLE_KEY) {
        return res.status(400).json({ error: 'Google API Key not configured. Please set it first.' });
      }
    } else if (provider === 'openai') {
      if (!OPENAI_KEY) {
        return res.status(400).json({ error: 'OpenAI API Key not configured. Please set it first.' });
      }
    } else if (provider === 'chiplingo') {
      if (!CHIPLINGO_KEY) {
        return res.status(400).json({ error: 'Chiplingo API Key not configured. Please set it first.' });
      }
      if (!CHIPLINGO_BASE) {
        return res.status(400).json({ error: 'Chiplingo Base URL not configured. Please set it first.' });
      }
    } else {
      if (!API_KEY) {
        return res.status(400).json({ error: 'API Key not configured. Please set it first.' });
      }
    }

    // 将上传的图片转为 base64
    const imagesBase64 = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const mime = file.mimetype || 'image/png';
        const b64  = file.buffer.toString('base64');
        imagesBase64.push(`data:${mime};base64,${b64}`);
      }
    }

    // 也支持传入图片 URL
    if (req.body.imageUrls) {
      try {
        const urls = JSON.parse(req.body.imageUrls);
        if (Array.isArray(urls)) {
          for (const u of urls) {
            if (typeof u === 'string' && u.startsWith('http')) {
              imagesBase64.push(u);
            }
          }
        }
      } catch (_) {}
    }

    // ---------- Google (Gemini) 分支 ----------
    if (provider === 'google') {
      const result = await generateGemini(model, prompt, imagesBase64, options, mode);
      recordImagesMeta(result.images, { prompt, model, mode, provider });
      return res.json({ success: true, ...result });
    }

    // ---------- OpenAI (GPT-Image) 分支 ----------
    if (provider === 'openai') {
      const result = await generateOpenAI(model, prompt, imagesBase64, options, mode);
      recordImagesMeta(result.images, { prompt, model, mode, provider });
      return res.json({ success: true, ...result });
    }

    // ---------- Chiplingo (glm-image / cogview-4) 分支 ----------
    if (provider === 'chiplingo') {
      const result = await generateChiplingo(model, prompt, imagesBase64, options, mode);
      recordImagesMeta(result.images, { prompt, model, mode, provider });
      return res.json({ success: true, ...result });
    }

    // ---------- 万相（默认）分支 ----------
    // 构建请求体
    const body = buildRequestBody(mode, model, prompt, imagesBase64, options);

    console.log(`[REQ] mode=${mode} model=${model} images=${imagesBase64.length} prompt="${prompt.substring(0, 50)}..."`);

    // 尝试同步调用
    let syncSuccess = false;
    let result = null;

    try {
      const syncResp = await proxiedFetch(SYNC_URL, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${API_KEY}`,
        },
        body: JSON.stringify(body),
      });

      const syncData = await syncResp.json();

      if (syncData.output?.choices) {
        syncSuccess = true;
        result = syncData;
      } else if (syncData.output?.task_id) {
        console.log(`[ASYNC] Sync API returned task_id: ${syncData.output.task_id}, polling...`);
        result = await pollTask(syncData.output.task_id);
        syncSuccess = true;
      } else if (syncData.code || syncData.message) {
        console.log(`[SYNC FAIL] ${syncData.code}: ${syncData.message}, trying async API...`);
      }
    } catch (e) {
      console.log(`[SYNC ERROR] ${e.message}, trying async API...`);
    }

    // 如果同步失败，尝试异步调用
    if (!syncSuccess) {
      console.log('[ASYNC] Creating async task...');
      const asyncResp = await proxiedFetch(ASYNC_URL, {
        method: 'POST',
        headers: {
          'Content-Type':    'application/json',
          'Authorization':   `Bearer ${API_KEY}`,
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify(body),
      });

      const asyncData = await asyncResp.json();

      if (asyncData.code || asyncData.message) {
        return res.status(400).json({
          error: asyncData.message || 'Failed to create task',
          code: asyncData.code
        });
      }

      const taskId = asyncData.output?.task_id;
      if (!taskId) {
        return res.status(500).json({ error: 'Failed to get task ID' });
      }

      console.log(`[ASYNC] task_id=${taskId}, polling...`);
      result = await pollTask(taskId);
    }

    // 处理结果
    const images = [];
    const texts  = [];
    const choices = result.output?.choices || [];

    for (const choice of choices) {
      const contents = choice.message?.content || [];
      for (const item of contents) {
        if (item.type === 'image' && item.image) {
          const localPath = await downloadImage(item.image, images.length);
          images.push({ url: item.image, localPath });
        } else if (item.type === 'text' && item.text) {
          texts.push(item.text);
        }
      }
    }

    console.log(`[DONE] ${images.length} image(s) generated`);

    recordImagesMeta(images, { prompt, model, mode, provider });

    res.json({
      success: true,
      images,
      texts,
      usage: result.usage || {},
      requestId: result.request_id || ''
    });

  } catch (error) {
    console.error('[ERROR]', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

/* ------------------------------------------------------------------ */
/*  启动服务（带端口冲突自动处理）                                       */
/* ------------------------------------------------------------------ */

function startServer(port) {
  const server = app.listen(port);

  server.on('listening', () => {
    const actual = server.address().port;
    console.log('');
    console.log('  ====================================================');
    console.log('       Wanxiang Image Studio');
    console.log('  ====================================================');
    console.log(`  URL:  http://localhost:${actual}`);
    console.log(`  Wanxiang API: ${API_KEY ? 'Configured (' + API_KEY.substring(0, 8) + '...)' : 'Not configured'}`);
    console.log(`  Google API:   ${GOOGLE_KEY ? 'Configured (' + GOOGLE_KEY.substring(0, 8) + '...)' : 'Not configured'}`);
    console.log(`  OpenAI API:   ${OPENAI_KEY ? 'Configured (' + OPENAI_KEY.substring(0, 8) + '...)' : 'Not configured'}`);
    console.log(`  Chiplingo:    ${CHIPLINGO_KEY && CHIPLINGO_BASE ? CHIPLINGO_BASE : 'Not configured'}`);
    console.log(`  Proxy:        ${PROXY_URL ? PROXY_URL : 'Not configured'}`);
    console.log('  ====================================================');
    console.log('');

    // 通知 VBS 浏览器脚本实际端口号（写入临时文件）
    const flagFile = path.join(require('os').tmpdir(), 'wanxiang_port.txt');
    fs.writeFileSync(flagFile, String(actual));
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      if (port < PORT + 10) {
        console.log(`[INFO] Port ${port} in use, switching to ${port + 1}...`);
        startServer(port + 1);
      } else {
        console.error(`[ERROR] Ports ${PORT}-${PORT + 10} all in use. Free a port and retry.`);
        process.exit(1);
      }
    } else {
      console.error('[ERROR] Startup failed:', err.message);
      process.exit(1);
    }
  });
}

startServer(PORT);
