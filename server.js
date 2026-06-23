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

/* ------------------------------------------------------------------ */
/*  配置（API Key + 保存路径，持久化到 config.json）                     */
/* ------------------------------------------------------------------ */

const PORT = 3000;

const configPath = path.join(__dirname, 'config.json');
const envPath    = path.join(__dirname, '.env.json');

// config.json 结构：{ apiKey, savePath }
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
  if (!cfg.savePath) cfg.savePath = '';
  return cfg;
}

let CONFIG = loadConfig();
let API_KEY = CONFIG.apiKey || '';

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

    const resp = await fetch(`${TASK_URL}/${taskId}`, {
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
    const resp = await fetch(imageUrl);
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

/* ------------------------------------------------------------------ */
/*  路由：获取状态（API Key + 保存路径）                                 */
/* ------------------------------------------------------------------ */

app.get('/api/status', (req, res) => {
  res.json({
    configured: !!API_KEY,
    keyPreview: API_KEY ? API_KEY.substring(0, 8) + '...' : 'Not configured',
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
/*  路由：配置（读取 / 更新保存路径）                                    */
/* ------------------------------------------------------------------ */

function saveConfigFile() {
  fs.writeFileSync(configPath, JSON.stringify({
    apiKey: CONFIG.apiKey || '',
    savePath: CONFIG.savePath || ''
  }, null, 2));
}

app.get('/api/config', (req, res) => {
  res.json({
    savePath: getSavePath(),
    savePathIsDefault: !CONFIG.savePath,
    defaultPath: path.join(__dirname, 'output')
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

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];

app.get('/api/history', (req, res) => {
  try {
    const dir = ensureSaveDir();
    let entries = [];
    const files = fs.readdirSync(dir);
    for (const name of files) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (!IMAGE_EXTS.includes(path.extname(name).toLowerCase())) continue;
        entries.push({
          name,
          url: `/files/${encodeURIComponent(name)}`,
          size: stat.size,
          mtime: stat.mtimeMs,
          date: stat.mtime.toISOString()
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
    if (!API_KEY) {
      return res.status(400).json({ error: 'API Key not configured. Please set it first.' });
    }

    // 解析表单字段
    const mode      = req.body.mode || 'text2img';        // text2img | edit | sequential | interleave
    const model     = req.body.model || 'wan2.7-image-pro';
    const prompt    = req.body.prompt || '';
    const options   = JSON.parse(req.body.options || '{}');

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

    // 构建请求体
    const body = buildRequestBody(mode, model, prompt, imagesBase64, options);

    console.log(`[REQ] mode=${mode} model=${model} images=${imagesBase64.length} prompt="${prompt.substring(0, 50)}..."`);

    // ---------- 尝试同步调用 ----------
    let syncSuccess = false;
    let result = null;

    try {
      const syncResp = await fetch(SYNC_URL, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${API_KEY}`,
        },
        body: JSON.stringify(body),
      });

      const syncData = await syncResp.json();

      if (syncData.output?.choices) {
        // 同步成功
        syncSuccess = true;
        result = syncData;
      } else if (syncData.output?.task_id) {
        // 某些模型/场景会自动进入异步模式，返回 task_id
        console.log(`[ASYNC] Sync API returned task_id: ${syncData.output.task_id}, polling...`);
        result = await pollTask(syncData.output.task_id);
        syncSuccess = true;
      } else if (syncData.code || syncData.message) {
        // 同步接口报错 → 尝试异步
        console.log(`[SYNC FAIL] ${syncData.code}: ${syncData.message}, trying async API...`);
      }
    } catch (e) {
      console.log(`[SYNC ERROR] ${e.message}, trying async API...`);
    }

    // ---------- 如果同步失败，尝试异步调用 ----------
    if (!syncSuccess) {
      console.log('[ASYNC] Creating async task...');
      const asyncResp = await fetch(ASYNC_URL, {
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

    // ---------- 处理结果 ----------
    const images = [];
    const texts  = [];

    // 异步返回格式：output.choices[].message.content[]
    // 同步返回格式：output.choices[].message.content[]
    const choices = result.output?.choices || [];

    for (const choice of choices) {
      const contents = choice.message?.content || [];
      for (const item of contents) {
        if (item.type === 'image' && item.image) {
          // 下载图片到本地
          const localPath = await downloadImage(item.image, images.length);
          images.push({
            url: item.image,
            localPath: localPath
          });
        } else if (item.type === 'text' && item.text) {
          texts.push(item.text);
        }
      }
    }

    console.log(`[DONE] ${images.length} image(s) generated`);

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
    console.log(`  API:  ${API_KEY ? 'Configured (' + API_KEY.substring(0, 8) + '...)' : 'Not configured - set it in the web page'}`);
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
