/*
 * ElevenLabs 正文朗读 —— SillyTavern 第三方扩展
 * 功能：把 AI 回复的正文清洗成适合朗读的纯文本，调用 ElevenLabs TTS 接口分段合成并顺序播放。
 * 依赖：SillyTavern 1.10+ ；只需一个 ElevenLabs API Key。
 */

import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';
// 同一模块再导一次命名空间：只为安全地拿 getRequestHeaders（酒馆转发要用 CSRF 头），
// 老版本酒馆没有这个导出时也不会让整个扩展崩掉。
import * as StCore from '../../../../script.js';

const MODULE_NAME = 'elevenlabs-tts';
const EXT_NAME = 'ElevenLabs 朗读';

const defaultSettings = {
    provider: 'elevenlabs', // elevenlabs | breeze
    apiKey: '',
    baseUrl: 'https://api.elevenlabs.io',
    voiceId: '',
    voiceName: '',
    modelId: 'eleven_multilingual_v2',
    modelCustom: '',
    stability: 0.5,
    similarity: 0.75,
    style: 0,
    speakerBoost: true,
    rate: 1.0,          // 播放倍速（本地调节，不消耗额度）
    volume: 1.0,
    maxChars: 1200,     // 单次请求最大字符数
    autoRead: false,    // 新消息自动朗读
    readMode: 'novel',  // novel=全文照读（默认，像听小说） / dialogue=只读台词
    stripActions: false,// 全文模式下是否跳过 *动作描写* 的内容
    chainRead: false,   // 读完这条接着读下一条 AI 回复

    // ---- Breeze Blue（breezeblue.cn）----
    breezeKey: '',
    breezeBaseUrl: 'https://api.breezeblue.cn',
    breezeModel: 'breeze-tts-2-multilingual',
    breezeVoiceId: '',
    breezeVoiceName: '',
    elVoiceId: '',
    elVoiceName: '',

    // ---- 请求通道 ----
    // direct = 浏览器直连服务商；tavern = 交给酒馆服务端的 /proxy/ 转发（不需要跑任何本地程序）
    proxyMode: 'direct',
};

/* ---------------- 设置读写 ---------------- */

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    const s = extension_settings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (s[key] === undefined) {
            s[key] = defaultSettings[key];
        }
    }
    return s;
}

/* ---------------- 运行时状态 ---------------- */

let runToken = 0;            // 每次朗读/停止都自增，旧任务据此自行退出
let currentAudio = null;
let pendingFinish = null;
const urlPool = new Set();
let playingMesId = null;
let paused = false;                     // 是否处于暂停态
let resumeWaiters = [];                 // 暂停时等待“继续”的解挂点
let chainCount = 0;          // 本轮连读了多长，防止误开连读把整本都读掉
const MAX_CHAIN = 200;

/** 找下一条可读的 AI 回复 */
function findNextAiMessage(mesId) {
    const chat = getContext().chat || [];
    for (let i = mesId + 1; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_user || m.is_system) continue;
        if (!String(m.mes || '').trim()) continue;
        return i;
    }
    return null;
}

/** 用户主动发起朗读（重置连读计数） */
function startReading(mesId) {
    chainCount = 0;
    speakMessage(mesId);
}

function clamp(v, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
}

function notify(text, type = 'info', timeOut = 4000) {
    console.log('[EL-TTS]', text);
    const t = window.toastr;
    if (!t) return;
    if (type === 'error') t.error(text, EXT_NAME, { timeOut });
    else if (type === 'warning' || type === 'warn') t.warning(text, EXT_NAME, { timeOut });
    else if (type === 'success') t.success(text, EXT_NAME, { timeOut });
    else t.info(text, EXT_NAME, { timeOut });
}

/* ---------------- 文本清洗 ---------------- */

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把消息正文变成适合朗读的纯文本。
 * @param {string} raw 原始消息
 * @param {object} s 设置
 * @param {string} name 角色名
 */
function cleanText(raw, s, name) {
    let t = String(raw || '');

    // 1. 去掉角色名前缀 “名字：”“**名字：**”
    if (name) {
        const re = new RegExp('^\\s*\\**' + escapeRegExp(name) + '\\**\\s*[:：]\\s*', 'i');
        t = t.replace(re, '');
    }

    // 2. 代码块、行内代码、HTML、宏、注释
    t = t.replace(/```[\s\S]*?```/g, ' ');
    t = t.replace(/~~~[\s\S]*?~~~/g, ' ');
    t = t.replace(/`([^`\n]*)`/g, '$1');
    t = t.replace(/<[^>]{1,200}>/g, ' ');
    t = t.replace(/\{\{[^{}]*\}\}/g, ' ');
    t = t.replace(/<!--[\s\S]*?-->/g, ' ');
    // 方括号：去掉符号；[旁白]、[笑] 这类纯标签整段丢掉，长内容是正文则保留
    t = t.replace(/[\[【]([^\[\]【】\n]{0,120})[\]】]/g, (m, inner) => {
        const v = String(inner || '').trim();
        if (!v) return ' ';
        if (v.length <= 4 && !/[，。！？；：、,.!?;:]/.test(v)) return ' ';
        return '\n' + v + '\n';
    });
    t = t.replace(/[\[\]【】]/g, ' ');

    // 3. 动作/心理描写（*斜体*）：全文模式默认照读，只把星号去掉
    if (s.stripActions) {
        t = t.replace(/\*[^*\n]{0,600}\*/g, ' ');
    }

    // 4. 只读引号里的台词（可选模式）
    if (s.readMode === 'dialogue') {
        const quotes = [];
        const re = /[“"「『]([^”"」』]{1,800})[”"」』]/g;
        let m;
        while ((m = re.exec(t)) !== null) {
            const piece = m[1].trim();
            if (piece) quotes.push(piece);
        }
        if (quotes.length) t = quotes.map((q) => q.replace(/[，、；,;]+$/, '')).join('\n');
    }

    // 5. Markdown 残留：标题符号、粗体/删除线/引用、列表符、链接
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    t = t.replace(/^[ \t]*#{1,6}[ \t]*/gm, '');
    t = t.replace(/^[ \t]*>[ \t]?/gm, '');
    t = t.replace(/^[ \t]*[-+*][ \t]+/gm, '');
    t = t.replace(/[*_~]{1,3}/g, '');
    t = t.replace(/^\s*-{3,}\s*$/gm, '');
    t = t.replace(/&nbsp;/gi, ' ');

    // 6. 空白整理：中文之间不留空格，标点前不留空格；保留段落换行（换行在 ElevenLabs 里等于自然停顿）
    t = t.replace(/\r/g, '');
    t = t.replace(/[ \t]{2,}/g, ' ');
    t = t.replace(/([\u4e00-\u9fa5])[ \t]+([\u4e00-\u9fa5])/g, '$1$2');
    t = t.replace(/[ \t]+([，。！？；：、）」』”’])/g, '$1');
    t = t.replace(/([（「『“‘])[ \t]+/g, '$1');
    t = t.replace(/\n{2,}/g, '\n');
    t = t.replace(/[ \t]*\n[ \t]*/g, '\n');
    return t.trim();
}

/** 按句子切块，保证每块不超过 maxChars */
function splitText(text, maxChars) {
    const clean = String(text || '').trim();
    if (!clean) return [];
    if (clean.length <= maxChars) return [clean];

    const sentences = clean.match(/[^。！？!?；;….\n]+[。！？!?；;….\n]?/g) || [clean];
    const out = [];
    let buf = '';

    for (const sentence of sentences) {
        if (sentence.length > maxChars) {
            if (buf.trim()) { out.push(buf); buf = ''; }
            for (let i = 0; i < sentence.length; i += maxChars) {
                out.push(sentence.slice(i, i + maxChars));
            }
            continue;
        }
        if ((buf + sentence).length > maxChars) {
            if (buf.trim()) out.push(buf);
            buf = sentence;
        } else {
            buf += sentence;
        }
    }
    if (buf.trim()) out.push(buf);
    return out.map(x => x.trim()).filter(Boolean);
}

/* ---------------- 接口调用 ---------------- */

const EL_BASE = 'https://api.elevenlabs.io';
const BREEZE_BASE = 'https://api.breezeblue.cn';   // 国内节点，已开放跨域，浏览器可直连

// Breeze Blue 的几个可用节点（同一套接口，只是域名不同）
// 只有 api.breezeblue.cn 开了跨域 → 可直连；另外两个没开跨域 → 走酒馆自带的 /proxy/ 转发
const BREEZE_NODES = [
    { value: BREEZE_BASE, label: '国内节点 api.breezeblue.cn（可直接连，推荐）', via: 'direct' },
    { value: 'https://api.breeze.blue', label: '国际节点 api.breeze.blue（走酒馆转发）', via: 'tavern' },
    { value: 'https://api.breezeblue.ai', label: '国际备用 api.breezeblue.ai（走酒馆转发）', via: 'tavern' },
    { value: 'custom', label: '自定义 / 自建代理地址', via: '' },
];

/* ---- 请求通道：直连 / 酒馆转发 ----
 * 酒馆（SillyTavern）自带一个同源转发口：把完整目标地址编码后挂在 /proxy/ 后面，
 * 由酒馆的 Node 服务端去请求上游，浏览器这边是同源请求，不存在跨域问题。
 * 这就是别的脚本“不用代理也能连国际站”的原因——它们不是浏览器直连，而是借酒馆转发。
 * 前提：酒馆 config.yaml 里 enableCorsProxy: true（默认就是开的）。
 */
function useTavernProxy(s) {
    return String(s.proxyMode || 'direct') === 'tavern';
}

/** 酒馆转发时的完整地址：/proxy/<编码后的目标URL>（must 编码，否则 URL 里的 ? 会被当成酒馆自己的查询串） */
function tavernUrl(fullUrl) {
    return '/proxy/' + encodeURIComponent(fullUrl);
}

/** 酒馆的 CSRF 头（POST 到同源路由必须带；不会被转发给上游，酒馆会剔除） */
function tavernHeaders() {
    try {
        if (typeof StCore.getRequestHeaders === 'function') {
            const h = StCore.getRequestHeaders();
            if (h && typeof h === 'object') return Object.assign({}, h);
        }
    } catch (e) { /* ignore */ }
    return {};
}

// 极少数环境拿不到 getRequestHeaders，就退回去问 /csrf-token 要一个
let cachedCsrf = '';
async function ensureTavernHeaders(headers) {
    const has = Object.keys(headers).some((k) => k.toLowerCase() === 'x-csrf-token');
    if (has) return headers;
    if (!cachedCsrf) {
        try {
            const r = await fetch('/csrf-token', { credentials: 'same-origin' });
            const d = await r.json();
            cachedCsrf = (d && d.token) || '';
        } catch (e) { /* 拿不到就算了，酒馆可能关了 CSRF */ }
    }
    if (cachedCsrf) headers['X-CSRF-Token'] = cachedCsrf;
    return headers;
}

/** 把「目标地址 + 业务头」变成实际请求（地址、头），按通道决定是否包 /proxy/ */
async function prepareRequest(fullUrl, s, extraHeaders) {
    const headers = Object.assign({}, extraHeaders || {}, buildHeaders(s));
    if (!useTavernProxy(s)) return { url: fullUrl, headers };
    const merged = Object.assign(tavernHeaders(), headers);

    // 酒馆开了 HTTP Basic 登录（云酒馆常见）时，getRequestHeaders() 会带上
    // Authorization: Basic xxx。这个头转发到上游会被服务商当成鉴权凭证
    // （Breeze 优先读 Authorization），结果就是明明 Key 填对了也回 401。
    // 我们统一用 xi-api-key，所以把 Basic 那条删掉；用户自己填的 Bearer 不动。
    for (const k of Object.keys(merged)) {
        if (k.toLowerCase() === 'authorization' && /^basic\s/i.test(String(merged[k]))) {
            delete merged[k];
        }
    }

    await ensureTavernHeaders(merged);
    return { url: tavernUrl(fullUrl), headers: merged };
}

/** Key 指纹：只显示前缀和长度，够判断“填没填、填的是哪家的”，又不会泄露 Key */
function keyFingerprint(s) {
    const raw = isBreeze(s) ? String(s.breezeKey || '') : String(s.apiKey || '');
    const key = raw.trim();
    const field = isBreeze(s) ? 'Breeze Key' : 'API Key';
    if (!key) return field + ' 是空的（没填，或被填到了另一个框里）';

    const issues = [];
    if (raw !== key) issues.push('首尾有空格');
    if (/[\u4e00-\u9fa5]/.test(key)) issues.push('含中文');
    if (/["'“”‘’]/.test(key)) issues.push('含引号');
    if (isBreeze(s) && !/^brz_/.test(key)) issues.push('不是 brz_ 开头');
    if (!isBreeze(s) && /^brz_/.test(key)) issues.push('这是 Breeze 的 Key，填错框了');

    const head = key.slice(0, 8);
    return field + ' = ' + head + '…（共 ' + key.length + ' 位' + (issues.length ? '，' + issues.join('、') : '') + '）';
}

function normalizeBase(baseUrl, fallback) {
    const fb = fallback || EL_BASE;
    const base = String(baseUrl || fb).trim().replace(/\/+$/, '');
    return base || fb;
}

/** 当前选的是不是 Breeze Blue */
function isBreeze(s) {
    return String(s.provider || '') === 'breeze';
}

/** 当前服务商要用的 Key */
function activeKey(s) {
    return isBreeze(s) ? String(s.breezeKey || '').trim() : String(s.apiKey || '').trim();
}

/** 当前服务商要用的 Base URL */
function activeBase(s) {
    return normalizeBase(isBreeze(s) ? s.breezeBaseUrl : s.baseUrl, isBreeze(s) ? BREEZE_BASE : EL_BASE);
}

/** 单段字符上限：Breeze 单请求默认 1000 字符，留点余量 */
function maxCharsFor(s) {
    return isBreeze(s) ? 900 : 3000;
}

function buildHeaders(s) {
    return {
        'xi-api-key': activeKey(s),
    };
}

async function readError(res, s) {
    let detail = '';
    let raw = '';
    try {
        raw = await res.text();
        try {
            const data = JSON.parse(raw);
            const d = data && data.detail ? data.detail : data;
            detail = typeof d === 'string' ? d : (d && d.message ? d.message : JSON.stringify(d));
            if (data && data.code) detail = '[' + data.code + '] ' + detail;
        } catch (e) {
            detail = raw;
        }
    } catch (e) {
        detail = '';
    }

    // 酒馆转发特有的几种回答，翻译成能照做的提示
    if (/CORS proxy is disabled/i.test(raw || '')) {
        return '酒馆的 CORS 代理是关闭状态：把 SillyTavern 的 config.yaml 里 enableCorsProxy 改成 true（或启动加 --corsProxy），重启酒馆；或者把「请求通道」切回"直连"';
    }
    if (/Unsupported endpoint/i.test(raw || '') || /<title[^>]*>\s*(SillyTavern|TauriTavern)/i.test(raw || '')) {
        return '这个酒馆没有 /proxy/ 转发口（旧版本或 TauriTavern 之类）。要么把「请求通道」切回"直连"，要么自己跑 proxy-server.js 再把节点选成"自定义 / 自建代理地址"';
    }
    if (res.status === 400 && /^unauthori[sz]ed$/i.test(res.statusText || '') && useTavernProxy(s || {})) {
        return 'HTTP 401：API Key 不对、或这个音色没有权限（经酒馆转发时，401 会被显示成 400 Unauthorized）。本次发送的是「' + keyFingerprint(s || {}) + '」';
    }
    if (res.status === 401) {
        let code = '';
        try { const d = JSON.parse(raw || '{}'); code = (d && d.code) || ''; } catch (e) { /* ignore */ }
        return 'HTTP 401' + (code ? ' ' + code : '') + '：服务端没认这个 Key。本次发送的是「' + keyFingerprint(s || {}) +
            '」。常见原因：① Key 没填，或填到了另一家服务商的框里；② Key 是在另一站点申请的（国内站 api.breezeblue.cn 与 国际站 api.breeze.blue 是两套账号，Key 不通用）；③ Key 已被删除/重置；④ 复制不全或带空格';
    }

    if (detail && detail.length > 200) detail = detail.slice(0, 200) + '…';
    return 'HTTP ' + res.status + (detail ? '：' + detail : '');
}

/** 把 Failed to fetch 这类错误翻译成人话：多半是跨域被拦，或者地址填错了 */
function explainNetworkError(s, err) {
    const raw = err && err.message ? err.message : String(err);
    if (!/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(raw)) return raw;

    const base = activeBase(s);
    const viaProxy = /127\.0\.0\.1|localhost|192\.168\.|^http:\/\/10\.|:\/8787|\/8787/i.test(base);

    if (useTavernProxy(s)) {
        return '连不上 ' + base + '（已经走酒馆转发）。先刷新一下酒馆页面；如果还不行，检查酒馆是否在运行、以及 config.yaml 里 enableCorsProxy 是否为 true';
    }
    if (isBreeze(s) && !viaProxy) {
        return '连不上 ' + base + '：这个节点没有开放跨域，浏览器直连会被拦。最省事的办法是把「请求通道」切成"经酒馆转发（/proxy）"——不需要跑任何程序，酒馆自己会转发；也可以换回国内节点 api.breezeblue.cn';
    }
    if (!isBreeze(s) && !viaProxy) {
        return '连不上 ' + base + '。可以先试把「请求通道」切成"经酒馆转发（/proxy）"；还不行再自己跑 proxy-server.js，把「API 地址」改成 http://127.0.0.1:8787';
    }
    return raw + '（检查代理地址、端口，以及 proxy-server.js 是否还在运行）';
}

function checkReady(s) {
    if (!activeKey(s)) {
        notify(isBreeze(s) ? '请先填写 Breeze Blue 的 API Key（brz_ 开头，breezeblue.cn → 工作台 → API 密钥）' : '请先填写 ElevenLabs API Key', 'error');
        return false;
    }
    if (!String(s.voiceId || '').trim()) {
        notify('请先选择或填写 Voice ID', 'error');
        return false;
    }
    return true;
}

/** 实际使用的模型 ID：填了自定义就用自定义 */
function resolveModel(s) {
    if (isBreeze(s)) return String(s.breezeModel || '').trim() || 'breeze-tts-2-multilingual';
    const custom = String(s.modelCustom || '').trim();
    if (custom) return custom;
    return s.modelId || 'eleven_multilingual_v2';
}

/**
 * 不同模型支持的参数不一样：
 * - v4 / v4_turbo：只支持 stability + similarity（style、speaker boost 一律不发）
 * - v3：同上，且 stability 只能取 0 / 0.5 / 1
 * - 其它老模型：四个参数都发
 */
function buildVoiceSettings(s, model) {
    // Breeze 的 voice_settings 字段是另一套：guidance_scale / use_speaker_boost / speed / volume
    // 我们只发 speaker boost，其余保持默认，避免把 ElevenLabs 的 stability 等字段发过去被拒
    if (isBreeze(s)) {
        return { use_speaker_boost: Boolean(s.speakerBoost) };
    }

    const isV4 = /^eleven_v4/i.test(model);
    const isV3 = /^eleven_v3/i.test(model);

    let stability = clamp(s.stability, 0, 1);
    if (isV3) {
        stability = [0, 0.5, 1].reduce((best, v) => (Math.abs(v - stability) < Math.abs(best - stability) ? v : best), 0);
    }

    const vs = {
        stability: stability,
        similarity_boost: clamp(s.similarity, 0, 1),
    };

    if (!isV4 && !isV3) {
        vs.style = clamp(s.style, 0, 1);
        vs.use_speaker_boost = Boolean(s.speakerBoost);
    }
    return vs;
}

async function fetchChunk(text, s) {
    const model = resolveModel(s);
    const voice = encodeURIComponent(String(s.voiceId).trim());
    const isBz = isBreeze(s);

    // 两家的接口路径一样，都是 POST /v1/text-to-speech/{voice_id}
    // 差别只在 output_format 取值与 voice_settings 结构
    const url = activeBase(s) + '/v1/text-to-speech/' + voice +
        (isBz ? '?output_format=mp3_24000_128' : '?output_format=mp3_44100_128');
    const req = await prepareRequest(url, s, {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
    });

    const body = {
        text: text,
        model_id: model,
        voice_settings: buildVoiceSettings(s, model),
    };
    // Breeze：不发 language_code，避免后端对 >500 字的中文请求再切段、插 0.25s 静音
    if (!isBz && String(s.languageCode || '').trim()) {
        body.language_code = String(s.languageCode).trim();
    }

    const res = await fetch(req.url, {
        method: 'POST',
        headers: Object.assign({
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg',
        }, req.headers),
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        throw new Error(await readError(res, s));
    }
    return await res.blob();
}

/* ---------------- 全局共享 + 播放 ---------------- */

// 页面上可能同时存在两份扩展实例（手动复制的 + 从链接安装的），旧版本的浮动条也可能残留。
// 把「音频集合」「停止钩子」挂到 window 上共享：任意一个停止按钮按下，所有实例一起停。
const CORE = window.__EL_TTS_CORE__ || (window.__EL_TTS_CORE__ = {
    audios: new Set(),
    hooks: [],
    instances: 0,
    uiReady: false,
});
CORE.instances++;
console.log('[EL-TTS] 实例已加载，当前实例数 =', CORE.instances);

function revokeAll() {
    for (const u of urlPool) {
        try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
    }
    urlPool.clear();
}

function flushResumeWaiters() {
    const waiters = resumeWaiters;
    resumeWaiters = [];
    for (const w of waiters) {
        try { w(); } catch (e) { /* ignore */ }
    }
}

function waitIfPaused() {
    if (!paused) return Promise.resolve();
    return new Promise((resolve) => { resumeWaiters.push(resolve); });
}

/** 暂停：当前这句停在原地，后面的分段也不会再出声 */
function pauseReading() {
    if (playingMesId === null || playingMesId === undefined) {
        notify('当前没有在朗读', 'info', 1500);
        return;
    }
    paused = true;
    for (const audio of CORE.audios) {
        try { audio.pause(); } catch (e) { /* ignore */ }
    }
    setPlayingUI(playingMesId, 'paused');
}

/** 继续：从暂停处接着出声 */
function resumeReading() {
    if (!paused && (playingMesId === null || playingMesId === undefined)) return;
    paused = false;
    flushResumeWaiters();
    for (const audio of CORE.audios) {
        const p = audio.play();
        if (p && typeof p.catch === 'function') {
            p.catch(() => { /* ignore */ });
        }
    }
    if (playingMesId !== null && playingMesId !== undefined) {
        setPlayingUI(playingMesId, 'playing');
    }
}

/** 本实例的「取消任务」钩子：任何一份实例按下停止，都会让本地循环立刻退出 */
const stopHook = () => {
    runToken++;
    paused = false;
    flushResumeWaiters();
    // 先停当前这句，再让 playBlob 的等待解挂（否则解挂后 audio 已从集合里摘掉，就掐不到了）
    if (currentAudio) {
        try { currentAudio.pause(); } catch (e) { /* ignore */ }
        currentAudio = null;
    }
    if (pendingFinish) {
        const finish = pendingFinish;
        pendingFinish = null;
        finish();
    }
    revokeAll();
    setPlayingUI(null, 'idle');
};
CORE.hooks.push(stopHook);

/**
 * 硬停。不只看自己这份实例：
 * 1) 触发所有实例的停止钩子（旧任务立刻退出，不会再请求或播放下一段）
 * 2) 掐掉所有登记过的音频元素
 * 3) 兜底扫一遍页面上的 audio/video
 */
function stopSpeaking(options) {
    const opts = options || {};
    let stopped = 0;

    // 重要顺序：先掐音频，再触发钩子。
    // 钩子里的 finish() 会把 audio 从集合里摘掉，摘掉之后就再也掐不到它了，
    // 表现就是「按了停止，声音还在继续」。所以必须先硬停，再取消任务。
    for (const audio of Array.from(CORE.audios)) {
        try { if (!audio.paused) stopped++; } catch (e) { /* ignore */ }
        try { audio.pause(); } catch (e) { /* ignore */ }
        try { audio.currentTime = 0; } catch (e) { /* ignore */ }
        try { audio.removeAttribute('src'); audio.load(); } catch (e) { /* ignore */ }
    }

    for (const hook of CORE.hooks.slice()) {
        try { hook(); } catch (e) { /* ignore */ }
    }

    CORE.audios.clear();

    try {
        document.querySelectorAll('audio, video').forEach((el) => {
            try { if (!el.paused) stopped++; el.pause(); } catch (e) { /* ignore */ }
        });
    } catch (e) { /* ignore */ }

    revokeAll();

    if (opts.feedback) {
        if (stopped > 0) {
            notify('已停止朗读（' + stopped + ' 段音频）', 'success', 1500);
        } else {
            notify('本扩展没有检测到正在播放的音频。如果还有声音，那是酒馆自带 TTS 在出声，请去扩展面板把它关掉。', 'warning', 8000);
        }
    }
}

function playBlob(blob) {
    return new Promise((resolve) => {
        const s = getSettings();
        const url = URL.createObjectURL(blob);
        urlPool.add(url);

        const audio = new Audio(url);
        currentAudio = audio;
        CORE.audios.add(audio);

        audio.volume = clamp(s.volume, 0, 1);
        audio.playbackRate = clamp(s.rate, 0.5, 2);
        audio.preload = 'auto';

        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            pendingFinish = null;
            CORE.audios.delete(audio);
            urlPool.delete(url);
            try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
            if (currentAudio === audio) currentAudio = null;
            resolve();
        };

        pendingFinish = done;
        audio.onended = done;
        audio.onerror = () => {
            console.warn('[EL-TTS] 音频播放失败');
            done();
        };

        (async () => {
            await waitIfPaused();          // 暂停态下先不播，等「继续」
            if (finished) return;
            const p = audio.play();
            if (p && typeof p.catch === 'function') {
                p.catch((err) => {
                    console.warn('[EL-TTS] play() 被拒绝：', err);
                    done();
                });
            }
        })();
    });
}

function setPlayingUI(mesId, state) {
    playingMesId = (mesId === null || mesId === undefined) ? null : mesId;
    const isPlaying = state === 'playing';
    const isPaused = state === 'paused';
    const active = isPlaying || isPaused;

    document.querySelectorAll('.el-tts-btn').forEach((btn) => {
        const mes = btn.closest('.mes');
        const id = mes ? mes.getAttribute('mesid') : null;
        const on = active && String(id) === String(mesId);
        btn.classList.toggle('el-tts-playing', on);
        btn.classList.toggle('el-tts-paused', on && isPaused);
        const icon = btn.querySelector('i');
        if (icon) {
            icon.className = on
                ? (isPaused ? 'fa-solid fa-play' : 'fa-solid fa-pause')
                : 'fa-solid fa-volume-high';
        }
    });

    const floating = document.getElementById('el-tts-floating');
    if (floating) {
        floating.style.display = active ? 'flex' : 'none';
        const pauseBtn = floating.querySelector('.el-tts-pause');
        if (pauseBtn) {
            pauseBtn.innerHTML = isPaused
                ? '<i class="fa-solid fa-play"></i> 继续'
                : '<i class="fa-solid fa-pause"></i> 暂停';
        }
    }
}

/** 朗读某条消息 */
async function speakMessage(mesId) {
    const s = getSettings();
    if (!checkReady(s)) return;

    const chat = getContext().chat || [];
    const msg = chat[Number(mesId)];
    if (!msg) return;

    const text = cleanText(msg.mes || '', s, msg.name);
    if (!text) {
        notify('这条消息没有可朗读的文字', 'warning');
        return;
    }

    stopSpeaking();
    paused = false;
    const myToken = ++runToken;
    setPlayingUI(Number(mesId), 'playing');

    const chunks = splitText(text, clamp(s.maxChars, 200, maxCharsFor(s)));
    let prefetch = null;
    let chaining = false;

    try {
        for (let i = 0; i < chunks.length; i++) {
            if (myToken !== runToken) return;

            // 边播边预取下一段，减少停顿
            const blob = await (prefetch || fetchChunk(chunks[i], s));
            prefetch = null;
            if (myToken !== runToken) return;

            if (i + 1 < chunks.length) {
                prefetch = fetchChunk(chunks[i + 1], s);
                prefetch.catch(() => { /* 由下一轮 await 统一处理 */ });
            }

            await playBlob(blob);
        }

        // 连读：把后面还没读的 AI 回复接着读下去（听小说用）
        if (s.chainRead && myToken === runToken && chainCount < MAX_CHAIN) {
            const next = findNextAiMessage(Number(mesId));
            if (next !== null) {
                chainCount++;
                chaining = true;
                setTimeout(() => {
                    if (myToken === runToken) speakMessage(next);
                }, 300);
                return;
            }
        }
    } catch (err) {
        console.error('[EL-TTS] 朗读失败：', err);
        notify('朗读失败：' + explainNetworkError(s, err), 'error', 9000);
    } finally {
        if (prefetch) prefetch.catch(() => { });
        if (!chaining && myToken === runToken) setPlayingUI(null, 'idle');
    }
}

/* ---------------- 消息按钮 ---------------- */

function decorateMessage(mesId) {
    const el = document.querySelector('.mes[mesid="' + mesId + '"]');
    if (!el) return;
    if (el.querySelector('.el-tts-btn')) return;

    const container = el.querySelector('.mes_buttons');
    if (!container) return;

    const btn = document.createElement('div');
    btn.className = 'mes_button el-tts-btn';
    btn.title = '用 ElevenLabs 朗读这条消息';
    btn.innerHTML = '<i class="fa-solid fa-volume-high"></i>';
    btn.dataset.mesid = String(mesId);
    container.appendChild(btn);
}

function decorateAllMessages() {
    document.querySelectorAll('.mes').forEach((el) => {
        const id = el.getAttribute('mesid');
        if (id !== null && id !== '') decorateMessage(id);
    });
}

/* ---------------- 设置面板 ---------------- */

const settingsHtml = `
<div id="el-tts-settings" class="el-tts-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>正文朗读（ElevenLabs / Breeze Blue）</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">

      <div class="el-row">
        <label for="el_provider">服务商</label>
        <select id="el_provider" class="text_pole">
          <option value="elevenlabs">ElevenLabs（官方）</option>
          <option value="breeze">Breeze Blue（breezeblue.cn，便宜、国内直连）</option>
        </select>
      </div>

      <div class="el-row">
        <label for="el_channel">请求通道</label>
        <select id="el_channel" class="text_pole">
          <option value="direct">直连（浏览器直接请求服务商）</option>
          <option value="tavern">经酒馆转发 /proxy（国际站、跨域被拦时用）</option>
        </select>
      </div>

      <div class="el-row" id="el_api_key_row">
        <label for="el_api_key">API Key</label>
        <input id="el_api_key" class="text_pole" type="password" autocomplete="off" placeholder="sk_xxxxxxxxxxxxxxxx">
      </div>
      <div class="el-row" id="el_base_url_row">
        <label for="el_base_url">API 地址</label>
        <input id="el_base_url" class="text_pole" type="text" placeholder="https://api.elevenlabs.io">
      </div>

      <div class="el-row" id="el_breeze_key_row">
        <label for="el_breeze_key">Breeze Key</label>
        <input id="el_breeze_key" class="text_pole" type="password" autocomplete="off" placeholder="brz_xxxxxxxxxxxx（breezeblue.cn → 工作台 → API 密钥）">
      </div>
      <div class="el-row" id="el_breeze_base_row">
        <label for="el_breeze_node">Breeze 节点</label>
        <select id="el_breeze_node" class="text_pole">
          <option value="https://api.breezeblue.cn">国内节点 api.breezeblue.cn（可直接连，推荐）</option>
          <option value="https://api.breeze.blue">国际节点 api.breeze.blue（没开跨域，需代理）</option>
          <option value="https://api.breezeblue.ai">国际备用 api.breezeblue.ai（没开跨域，需代理）</option>
          <option value="custom">自定义 / 代理地址</option>
        </select>
      </div>
      <div class="el-row" id="el_breeze_url_row" style="display:none">
        <label for="el_breeze_base_url">地址</label>
        <input id="el_breeze_base_url" class="text_pole" type="text" placeholder="http://127.0.0.1:8787/breeze-global">
      </div>
      <div class="el-row" id="el_breeze_model_row">
        <label for="el_breeze_model">Breeze 模型</label>
        <select id="el_breeze_model" class="text_pole">
          <option value="breeze-tts-2-multilingual">breeze-tts-2-multilingual（多语言，中文用这个）</option>
          <option value="breeze-tts-2">breeze-tts-2（主模型，中文短句也可）</option>
          <option value="breeze-tts-2.6">breeze-tts-2.6（较新，支持发音词典）</option>
        </select>
      </div>

      <div class="el-row">
        <label for="el_voice_select">音色</label>
        <select id="el_voice_select" class="text_pole">
          <option value="">（先填 API Key，再点“获取音色列表”）</option>
        </select>
      </div>
      <div class="el-row">
        <label for="el_voice_id">Voice ID</label>
        <input id="el_voice_id" class="text_pole" type="text" placeholder="例如 21m00Tcm4TlvDq8ikWAM">
      </div>
      <div class="el-btns">
        <div id="el_refresh_voices" class="menu_button">获取音色列表</div>
        <div id="el_check_quota" class="menu_button">查询额度</div>
        <div id="el_test_key" class="menu_button" title="查清 401 到底卡在哪：Key 有没有带上、哪种鉴权头被接受">自检 Key</div>
        <div id="el_pause" class="menu_button">暂停 / 继续</div>
        <div id="el_stop" class="menu_button">停止朗读</div>
        <div id="el_diag" class="menu_button" title="排查播放异常用">诊断</div>
      </div>

      <div class="el-row" id="el_model_row">
        <label for="el_model">模型</label>
        <select id="el_model" class="text_pole">
          <option value="eleven_v4">eleven_v4（v4，情感最强，适合小说长文）</option>
          <option value="eleven_v4_turbo">eleven_v4_turbo（v4 Turbo，实时、延迟约 100ms）</option>
          <option value="eleven_v3">eleven_v3（v3，表现力强）</option>
          <option value="eleven_multilingual_v2">eleven_multilingual_v2（多语言，最稳定）</option>
          <option value="eleven_flash_v2_5">eleven_flash_v2_5（最快、省额度）</option>
          <option value="eleven_turbo_v2_5">eleven_turbo_v2_5（旧版低延迟，已被 flash 取代）</option>
        </select>
      </div>
      <div class="el-row" id="el_model_custom_row">
        <label for="el_model_custom">自定义模型</label>
        <input id="el_model_custom" class="text_pole" type="text" placeholder="留空则用上面选的；有新模型可填 model_id">
      </div>
      <small class="el-hint" id="el_provider_hint">v4 / v3 只吃 stability 和 similarity 两个参数，风格 style、Speaker Boost 会被忽略（不会报错）。</small>

      <div class="el-grid">
        <div class="el-slider">
          <label>稳定度 stability <span id="el_stability_val">0.50</span></label>
          <input id="el_stability" type="range" min="0" max="1" step="0.05">
        </div>
        <div class="el-slider">
          <label>相似度 similarity <span id="el_similarity_val">0.75</span></label>
          <input id="el_similarity" type="range" min="0" max="1" step="0.05">
        </div>
        <div class="el-slider">
          <label>风格 style <span id="el_style_val">0.00</span></label>
          <input id="el_style" type="range" min="0" max="1" step="0.05">
        </div>
        <div class="el-slider">
          <label>播放倍速 <span id="el_rate_val">1.00</span></label>
          <input id="el_rate" type="range" min="0.5" max="2" step="0.05">
        </div>
        <div class="el-slider">
          <label>音量 <span id="el_volume_val">1.00</span></label>
          <input id="el_volume" type="range" min="0" max="1" step="0.05">
        </div>
        <div class="el-slider">
          <label for="el_max_chars">单段字符上限</label>
          <input id="el_max_chars" class="text_pole" type="number" min="200" max="3000" step="100">
        </div>
      </div>

      <div class="el-row">
        <label for="el_read_mode">朗读内容</label>
        <select id="el_read_mode" class="text_pole">
          <option value="novel">全文照读（像听小说，推荐）</option>
          <option value="dialogue">只读引号里的台词</option>
        </select>
      </div>

      <label class="checkbox_label" for="el_auto_read">
        <input id="el_auto_read" type="checkbox">
        <span>新回复自动朗读</span>
      </label>
      <label class="checkbox_label" for="el_chain_read">
        <input id="el_chain_read" type="checkbox">
        <span>连读：读完这条接着读下一条 AI 回复</span>
      </label>
      <label class="checkbox_label" for="el_strip_actions">
        <input id="el_strip_actions" type="checkbox">
        <span>跳过 *动作/心理描写*（默认不跳，整段照读）</span>
      </label>
      <label class="checkbox_label" for="el_speaker_boost">
        <input id="el_speaker_boost" type="checkbox">
        <span>Speaker Boost（人声更清晰）</span>
      </label>

      <small class="el-hint">
        每条消息按钮栏的小喇叭：第一下开始读（旁白、动作、台词全读），读的时候图标变成暂停，再点一下暂停，暂停时图标变回播放，点一下接着读。<br>
        右下角浮动条有「暂停 / 停止」两个按钮，读长段落时用它最省事。<br>
        想一口气听下去，勾上「连读」，读完当前这条会自动接着读下一条 AI 回复。<br>
        <b>连不上国际站怎么办</b>：把「请求通道」切成"经酒馆转发 /proxy"就行——酒馆自己有一个同源转发口（<code>/proxy/</code>），由酒馆服务端去访问上游，浏览器这边不算跨域，不用跑任何代理程序（前提：config.yaml 里 <code>enableCorsProxy: true</code>，默认是开的）。<br>
        如果你更想自己可控，也可以在电脑/Termux 上跑附带的 proxy-server.js，把节点选成"自定义 / 自建代理地址"填 http://127.0.0.1:8787/breeze-global。
      </small>
    </div>
  </div>
</div>`;

function loadSettingsUI() {
    const s = getSettings();
    $('#el_provider').val(isBreeze(s) ? 'breeze' : 'elevenlabs');
    $('#el_channel').val(useTavernProxy(s) ? 'tavern' : 'direct');
    $('#el_api_key').val(s.apiKey);
    $('#el_base_url').val(s.baseUrl || EL_BASE);
    $('#el_breeze_key').val(s.breezeKey || '');
    $('#el_breeze_base_url').val(s.breezeBaseUrl || BREEZE_BASE);
    syncBreezeNodeUI();
    $('#el_breeze_model').val(s.breezeModel || 'breeze-tts-2-multilingual');
    $('#el_voice_id').val(s.voiceId);
    $('#el_model').val(s.modelId);
    $('#el_model_custom').val(s.modelCustom || '');
    $('#el_read_mode').val(s.readMode === 'dialogue' ? 'dialogue' : 'novel');
    $('#el_stability').val(s.stability);
    $('#el_similarity').val(s.similarity);
    $('#el_style').val(s.style);
    $('#el_rate').val(s.rate);
    $('#el_volume').val(s.volume);
    $('#el_max_chars').val(s.maxChars);
    $('#el_auto_read').prop('checked', Boolean(s.autoRead));
    $('#el_chain_read').prop('checked', Boolean(s.chainRead));
    $('#el_strip_actions').prop('checked', Boolean(s.stripActions));
    $('#el_speaker_boost').prop('checked', Boolean(s.speakerBoost));

    $('#el_stability_val').text(clamp(s.stability, 0, 1).toFixed(2));
    $('#el_similarity_val').text(clamp(s.similarity, 0, 1).toFixed(2));
    $('#el_style_val').text(clamp(s.style, 0, 1).toFixed(2));
    $('#el_rate_val').text(clamp(s.rate, 0.5, 2).toFixed(2));
    $('#el_volume_val').text(clamp(s.volume, 0, 1).toFixed(2));

    if (s.voiceId && s.voiceName) {
        const opt = document.createElement('option');
        opt.value = s.voiceId;
        opt.textContent = s.voiceName;
        $('#el_voice_select').append(opt);
        $('#el_voice_select').val(s.voiceId);
    }

    updateProviderUI();
}

/** 把当前地址同步到节点下拉：匹配不上已有节点就当“自定义”，并露出地址框 */
function syncBreezeNodeUI() {
    const s = getSettings();
    const url = String(s.breezeBaseUrl || BREEZE_BASE).trim();
    const matched = BREEZE_NODES.find((n) => n.value !== 'custom' && n.value === url);

    if (matched) {
        $('#el_breeze_node').val(matched.value);
        $('#el_breeze_url_row').hide();
    } else {
        $('#el_breeze_node').val('custom');
        $('#el_breeze_url_row').show();
    }
    $('#el_breeze_base_url').val(url);
}

/** 按当前服务商显示/隐藏对应输入框，并补默认地址 */
function updateProviderUI() {
    const s = getSettings();
    const bz = isBreeze(s);

    $('#el_provider').val(bz ? 'breeze' : 'elevenlabs');
    $('#el_api_key_row, #el_base_url_row, #el_model_row, #el_model_custom_row').toggle(!bz);
    $('#el_breeze_key_row, #el_breeze_base_row, #el_breeze_model_row').toggle(bz);

    if (bz) {
        if (!String(s.breezeBaseUrl || '').trim()) {
            s.breezeBaseUrl = BREEZE_BASE;
        }
        syncBreezeNodeUI();
        $('#el_provider_hint')
            .text('Breeze Blue：路径与 ElevenLabs 相同（/v1/text-to-speech/{voice_id}）。国内节点 api.breezeblue.cn 开放了跨域、可直连；国际站 api.breeze.blue / api.breezeblue.ai 没开跨域，必须把「请求通道」选成"经酒馆转发"。单请求上限 1000 字符（这里按 900 切段）。计费：汉字 1 个 = 0.2 credit，充值 $3 得 1 万 credits。');
    } else {
        if (!String(s.baseUrl || '').trim()) {
            s.baseUrl = EL_BASE;
            $('#el_base_url').val(EL_BASE);
        }
        $('#el_provider_hint')
            .text('v4 / v3 只吃 stability 和 similarity 两个参数，风格 style、Speaker Boost 会被忽略（不会报错）。');
    }
}

/** 自检：酒馆的 /proxy/ 转发口到底能不能用（挑一个不需要 Key 也会回话的地址探一下） */
async function probeTavernProxy() {
    const s = getSettings();
    const target = activeBase(s) + '/v1/models';
    try {
        const res = await fetch(tavernUrl(target), { headers: Object.assign(tavernHeaders(), buildHeaders(s)) });
        const text = await res.text().catch(() => '');
        if (/CORS proxy is disabled/i.test(text)) {
            notify('酒馆的转发口是关的：把 config.yaml 里 enableCorsProxy 改成 true 再重启酒馆，或启动时加 --corsProxy', 'error', 14000);
            return false;
        }
        if (/Unsupported endpoint/i.test(text) || /<title[^>]*>\s*(SillyTavern|TauriTavern)/i.test(text)) {
            notify('这个酒馆没有 /proxy/ 转发口（旧版本或 TauriTavern 之类），只能直连或用自建代理', 'error', 12000);
            return false;
        }
        if (res.ok) {
            notify('酒馆转发可用：/proxy 已通', 'success', 6000);
        } else {
            notify('酒馆转发通着（上游回了 HTTP ' + res.status + '，多半是 Key 没填对，通道本身没问题）', 'info', 9000);
        }
        return true;
    } catch (err) {
        notify('酒馆转发测试失败：' + (err && err.message ? err.message : err) + '（刷新页面再试）', 'error', 9000);
        return false;
    }
}

/** 按给定头发一次请求（通道规则与正式请求一致），返回 {status, code, body} */
async function probeWithHeaders(targetUrl, s, hdrs) {
    const withAccept = Object.assign({ 'Accept': 'application/json' }, hdrs);
    let res;
    if (!useTavernProxy(s)) {
        res = await fetch(targetUrl, { headers: withAccept });
    } else {
        const merged = Object.assign(tavernHeaders(), withAccept);
        for (const k of Object.keys(merged)) {
            if (k.toLowerCase() === 'authorization' && /^basic\s/i.test(String(merged[k]))) delete merged[k];
        }
        await ensureTavernHeaders(merged);
        res = await fetch(tavernUrl(targetUrl), { headers: merged });
    }
    const body = await res.text().catch(() => '');
    let code = '';
    let extra = '';
    try {
        const d = JSON.parse(body);
        code = d.code || '';
        if (d.api_key && d.api_key.credit_remaining !== undefined) {
            extra = '额度 ' + d.api_key.credit_remaining + ' credits';
        } else if (d.detail && typeof d.detail === 'string' && d.detail.length < 60) {
            extra = d.detail;
        }
    } catch (e) {
        if (/<title/i.test(body)) extra = '返回的是网页（可能是酒馆登录页）';
        else extra = body.slice(0, 60);
    }
    return { status: res.status, code, extra };
}

/** 自检 Key：分别用两种鉴权头问同一个接口，把结果摊开给人看 */
async function testKeyAuth() {
    const s = getSettings();
    const key = activeKey(s);
    const base = activeBase(s);
    const lines = [
        '服务商 ' + (isBreeze(s) ? 'Breeze Blue' : 'ElevenLabs'),
        '地址 ' + base + (useTavernProxy(s) ? '（经酒馆转发）' : '（直连）'),
        keyFingerprint(s),
    ];

    if (!key) {
        notify(lines.join(' · ') + ' → 先把 Key 填上', 'error', 12000);
        return;
    }

    const voicesUrl = base + (isBreeze(s) ? '/v1/voices?page_size=1' : '/v1/voices');
    const meUrl = base + (isBreeze(s) ? '/v1/api-keys/current' : '/v1/user/subscription');

    const forms = [
        ['xi-api-key', { 'xi-api-key': key }],
        ['Bearer', { 'Authorization': 'Bearer ' + key }],
    ];

    const rows = [];
    for (const [name, h] of forms) {
        try {
            const r = await probeWithHeaders(voicesUrl, s, h);
            rows.push(name + ' → ' + r.status + (r.code ? ' ' + r.code : '') + (r.extra ? '（' + r.extra + '）' : ''));
        } catch (err) {
            rows.push(name + ' → 网络错误：' + (err && err.message ? err.message : err));
        }
    }

    // 再用 xi-api-key 问一次账号信息，能看出这个 Key 属于哪一侧、还有多少额度
    try {
        const r = await probeWithHeaders(meUrl, s, { 'xi-api-key': key });
        rows.push('账号信息 → ' + r.status + (r.code ? ' ' + r.code : '') + (r.extra ? '（' + r.extra + '）' : ''));
    } catch (err) {
        rows.push('账号信息 → 网络错误：' + (err && err.message ? err.message : err));
    }

    const text = lines.join('\n') + '\n\n' + rows.join('\n');
    notify('自检结果：' + rows.join(' ｜ '), /→ 200/.test(rows.join(' ')) ? 'success' : 'warning', 18000);
    console.log('[EL-TTS] Key 自检\n' + text);
}

async function refreshVoices() {
    const s = getSettings();
    if (!activeKey(s)) {
        notify('请先填写 ' + (isBreeze(s) ? 'Breeze Blue 的 API Key（brz_ 开头）' : 'ElevenLabs API Key'), 'error');
        return;
    }
    const btn = $('#el_refresh_voices');
    btn.text('获取中…');
    try {
        // Breeze 的 /v1/voices 支持 language_code=zh 过滤，中文项目直接只取其音色更省事
        const url = activeBase(s) + (isBreeze(s) ? '/v1/voices?page_size=100&language_code=zh' : '/v1/voices');
        const req = await prepareRequest(url, s, { 'Accept': 'application/json' });
        const res = await fetch(req.url, { headers: req.headers });
        if (!res.ok) throw new Error(await readError(res, s));
        const data = await res.json();
        let voices = (data && data.voices) || [];

        const sel = $('#el_voice_select');
        sel.empty();
        sel.append(new Option('（选择音色）', ''));
        for (const v of voices) {
            let extra = '';
            if (isBreeze(s)) {
                extra = [v.accent, v.gender, v.voice_type === 'personal' ? '我的音色' : ''].filter(Boolean).join(' · ');
            } else {
                const labels = v.labels || {};
                extra = [labels.accent, labels.gender, v.category].filter(Boolean).join(' · ');
            }
            sel.append(new Option((v.name || v.voice_id) + (extra ? '（' + extra + '）' : ''), v.voice_id));
        }
        if (s.voiceId) sel.val(s.voiceId);

        // 中文音色可能为空，提示改用不过滤的列表
        if (isBreeze(s) && voices.length === 0) {
            notify('中文音色的列表是空的，可以改成不筛选：把「音色」下拉先空着，直接点「获取音色列表」再试，或手动填 Voice ID', 'warning', 9000);
        } else {
            notify('已获取 ' + voices.length + ' 个音色', 'success');
        }
    } catch (err) {
        notify('获取音色失败：' + explainNetworkError(s, err), 'error', 9000);
    } finally {
        btn.text('获取音色列表');
    }
}

async function checkQuota() {
    const s = getSettings();
    if (!activeKey(s)) {
        notify('请先填写 API Key', 'error');
        return;
    }

    // Breeze：额度是 credits，1 credit = 10 计费单位；汉字算 2 单位，也就是 1 个汉字 0.2 credit
    if (isBreeze(s)) {
        try {
            const q = await prepareRequest(activeBase(s) + '/v1/api-keys/current', s, { 'Accept': 'application/json' });
            const res = await fetch(q.url, { headers: q.headers });
            if (!res.ok) throw new Error(await readError(res, s));
            const d = await res.json();
            const key = (d && d.api_key) || {};
            const left = key.credit_remaining;
            if (left === null || left === undefined) {
                notify('这个 Key 没有设置额度上限，账户余额请看 breezeblue.cn 工作台的使用量页面', 'info', 9000);
            } else {
                const chars = Math.floor(Number(left) * 5); // 1 credit ≈ 5 个汉字
                notify('Key 剩余 ' + left + ' credits ≈ 还能读约 ' + chars.toLocaleString() + ' 个汉字（已用 ' + (key.credit_used || 0) + '）', 'info', 10000);
            }
        } catch (err) {
            notify('查询额度失败：' + (err && err.message ? err.message : err), 'error', 8000);
        }
        return;
    }

    try {
        const q = await prepareRequest(normalizeBase(s.baseUrl) + '/v1/user/subscription', s, { 'Accept': 'application/json' });
        const res = await fetch(q.url, { headers: q.headers });
        if (!res.ok) throw new Error(await readError(res, s));
        const d = await res.json();
        let reset = '—';
        if (d && d.next_character_count_reset_unix) {
            try {
                reset = new Date(d.next_character_count_reset_unix * 1000).toLocaleDateString();
            } catch (e) { /* ignore */ }
        }
        notify('已用 ' + d.character_count + ' / ' + d.character_limit + ' 字符，' + reset + ' 重置', 'info', 9000);
    } catch (err) {
        notify('查询额度失败：' + (err && err.message ? err.message : err), 'error', 8000);
    }
}

function bindSettingsEvents() {
    const s = getSettings();

    $('#el_provider').on('change', function () {
        const next = String($(this).val() || 'elevenlabs');
        const wasBreeze = isBreeze(s);

        // 两家音色不通用（ElevenLabs 是 21m00Tcm…，Breeze 是 voc_xxx），切换时各存各的
        if (wasBreeze) { s.breezeVoiceId = s.voiceId; s.breezeVoiceName = s.voiceName; }
        else { s.elVoiceId = s.voiceId; s.elVoiceName = s.voiceName; }

        s.provider = next === 'breeze' ? 'breeze' : 'elevenlabs';

        if (isBreeze(s)) { s.voiceId = s.breezeVoiceId || ''; s.voiceName = s.breezeVoiceName || ''; }
        else { s.voiceId = s.elVoiceId || ''; s.voiceName = s.elVoiceName || ''; }

        $('#el_voice_id').val(s.voiceId);
        $('#el_voice_select').val(s.voiceId);
        if (isBreeze(s)) $('#el_breeze_model').val(s.breezeModel || 'breeze-tts-2-multilingual');
        else $('#el_model').val(s.modelId);

        saveSettingsDebounced();
        updateProviderUI();
        notify(isBreeze(s) ? '已切到 Breeze Blue：填 brz_ 开头的 Key，再点「获取音色列表」选中文音色' : '已切到 ElevenLabs', 'info', 5000);
    });
    $('#el_channel').on('change', function () {
        const v = String($(this).val() || 'direct');
        s.proxyMode = v === 'tavern' ? 'tavern' : 'direct';
        saveSettingsDebounced();
        if (v === 'tavern') {
            notify('已切到「经酒馆转发」：请求由酒馆服务端发出，不受跨域限制。正在自检通道…', 'info', 6000);
            probeTavernProxy();
        } else {
            notify('已切回直连：浏览器直接请求服务商，只有开放了跨域的地址（如 api.breezeblue.cn）才通', 'info', 7000);
        }
    });
    $('#el_breeze_key').on('input', function () {
        s.breezeKey = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#el_breeze_node').on('change', function () {
        const v = String($(this).val() || '');
        const node = BREEZE_NODES.find((n) => n.value === v);
        if (v === 'custom') {
            $('#el_breeze_url_row').show();
            return;
        }
        s.breezeBaseUrl = v;
        $('#el_breeze_base_url').val(v);
        $('#el_breeze_url_row').hide();

        // 节点自带通道建议：国际节点没开跨域 → 自动切到酒馆转发；国内节点 → 自动回直连
        if (node && node.via === 'tavern' && !useTavernProxy(s)) {
            s.proxyMode = 'tavern';
            $('#el_channel').val('tavern');
            notify('这个节点没开放跨域，已自动把「请求通道」切到"经酒馆转发"，不用跑任何程序。', 'info', 8000);
            probeTavernProxy();
        } else if (node && node.via === 'direct' && useTavernProxy(s)) {
            s.proxyMode = 'direct';
            $('#el_channel').val('direct');
            notify('国内节点开了跨域，已自动切回"直连"（更少一层转发，出问题也好排查）。', 'info', 6000);
        }
        saveSettingsDebounced();
    });
    $('#el_breeze_base_url').on('input', function () {
        s.breezeBaseUrl = String($(this).val() || '').trim() || BREEZE_BASE;
        saveSettingsDebounced();
    });
    $('#el_breeze_model').on('change', function () {
        s.breezeModel = String($(this).val() || 'breeze-tts-2-multilingual');
        saveSettingsDebounced();
    });

    $('#el_api_key').on('input', function () {
        s.apiKey = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#el_base_url').on('input', function () {
        s.baseUrl = String($(this).val() || '').trim() || 'https://api.elevenlabs.io';
        saveSettingsDebounced();
    });
    $('#el_voice_id').on('input', function () {
        s.voiceId = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#el_voice_select').on('change', function () {
        const id = String($(this).val() || '');
        if (!id) return;
        s.voiceId = id;
        s.voiceName = $(this).find('option:selected').text();
        $('#el_voice_id').val(id);
        saveSettingsDebounced();
    });
    $('#el_model').on('change', function () {
        s.modelId = String($(this).val() || 'eleven_multilingual_v2');
        saveSettingsDebounced();
    });
    $('#el_model_custom').on('input', function () {
        s.modelCustom = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });

    const sliders = [
        ['#el_stability', '#el_stability_val', 'stability'],
        ['#el_similarity', '#el_similarity_val', 'similarity'],
        ['#el_style', '#el_style_val', 'style'],
        ['#el_rate', '#el_rate_val', 'rate'],
        ['#el_volume', '#el_volume_val', 'volume'],
    ];
    for (const [inputSel, labelSel, key] of sliders) {
        $(inputSel).on('input', function () {
            const v = Number($(this).val());
            s[key] = v;
            $(labelSel).text(Number(v).toFixed(2));
            saveSettingsDebounced();
        });
    }

    $('#el_max_chars').on('input', function () {
        s.maxChars = clamp($(this).val(), 200, maxCharsFor(s));
        saveSettingsDebounced();
    });

    const toggles = [
        ['#el_auto_read', 'autoRead'],
        ['#el_chain_read', 'chainRead'],
        ['#el_strip_actions', 'stripActions'],
        ['#el_speaker_boost', 'speakerBoost'],
    ];
    for (const [sel, key] of toggles) {
        $(sel).on('change', function () {
            s[key] = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });
    }

    $('#el_read_mode').on('change', function () {
        s.readMode = String($(this).val() || 'novel');
        saveSettingsDebounced();
    });

    $('#el_refresh_voices').on('click', refreshVoices);
    $('#el_test_key').on('click', testKeyAuth);
    $('#el_diag').on('click', runDiagnostics);
    $('#el_check_quota').on('click', checkQuota);
    $('#el_stop').on('click', function () { stopSpeaking({ feedback: true }); });
    $('#el_pause').on('click', function () {
        if (paused) resumeReading();
        else pauseReading();
    });
}

/** 诊断：看看现在到底有几个实例、几个音频在响 */
function runDiagnostics() {
    const domAudios = document.querySelectorAll('audio, video');
    let playingDom = 0;
    domAudios.forEach((el) => { try { if (!el.paused) playingDom++; } catch (e) { /* ignore */ } });
    let playingPool = 0;
    for (const a of CORE.audios) { try { if (!a.paused) playingPool++; } catch (e) { /* ignore */ } }
    notify('扩展实例 ' + CORE.instances + ' 个 · 本扩展音频 ' + CORE.audios.size + '（在播 ' + playingPool + '）· 页面 audio ' + domAudios.length + '（在播 ' + playingDom + '）', 'info', 9000);
    console.log('[EL-TTS] 诊断', {
        instances: CORE.instances,
        coreAudios: CORE.audios.size,
        playingPool,
        domAudios: domAudios.length,
        playingDom,
        playingMesId,
        paused,
    });
    // 顺手测一下当前通道通不通（不耗额度，只看能不能拿到上游回话）
    const s = getSettings();
    notify('Key：' + keyFingerprint(s), 'info', 8000);
    if (useTavernProxy(s)) {
        probeTavernProxy();
    } else {
        notify('当前是直连通道：' + activeBase(s) + '（跨域被拦就切「经酒馆转发」）', 'info', 6000);
    }
}

/* ---------------- 事件绑定 ---------------- */

function onMessageReceived(mesId) {
    const s = getSettings();
    if (!s.autoRead) return;
    if (typeof mesId !== 'number') return;
    const msg = (getContext().chat || [])[mesId];
    if (!msg || msg.is_user || msg.is_system) return;
    if (!String(s.apiKey || '').trim() || !String(s.voiceId || '').trim()) return;
    setTimeout(() => startReading(mesId), 250);
}

jQuery(async () => {
    // 同一份扩展被装了两次（手动复制 + 从链接安装）时，只让第一份建界面。
    // 两份实例共用 window.__EL_TTS_CORE__，所以停止按钮对两份都生效。
    if (CORE.uiReady) {
        console.warn('[EL-TTS] 检测到重复安装的扩展实例，已跳过第二份的界面初始化。建议删掉多余的那一份。');
        return;
    }
    CORE.uiReady = true;

    const panel = $('#extensions_settings').length ? $('#extensions_settings') : $('#extensions_settings2');
    panel.append(settingsHtml);
    loadSettingsUI();
    bindSettingsEvents();

    // 悬浮控制条（暂停/继续 + 停止）
    // 先移除旧版本残留的浮动条，避免旧元素占位导致新按钮的监听器绑不上
    {
        const stale = document.getElementById('el-tts-floating');
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    }
    {
        const floating = document.createElement('div');
        floating.id = 'el-tts-floating';
        floating.innerHTML =
            '<span class="el-tts-pause" role="button" tabindex="0"><i class="fa-solid fa-pause"></i> 暂停</span>' +
            '<span class="el-tts-stop" role="button" tabindex="0"><i class="fa-solid fa-stop"></i> 停止</span>';
        floating.style.display = 'none';
        document.body.appendChild(floating);

        $(floating).on('click', '.el-tts-pause', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (paused) resumeReading();
            else pauseReading();
        });
        $(floating).on('click', '.el-tts-stop', function (e) {
            e.preventDefault();
            e.stopPropagation();
            stopSpeaking({ feedback: true });
        });
    }

    // 消息按钮：未读→开始读；读中→暂停；暂停→继续
    $(document).on('click', '.el-tts-btn', function (e) {
        e.preventDefault();
        e.stopPropagation();
        const mes = $(this).closest('.mes');
        const id = mes.attr('mesid');
        if (id === undefined || id === null || id === '') return;
        const same = String(playingMesId) === String(id);
        if (same && paused) {
            resumeReading();
        } else if (same) {
            pauseReading();
        } else {
            startReading(Number(id));
        }
    });

    decorateAllMessages();

    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (mesId) => decorateMessage(mesId));
    eventSource.on(event_types.USER_MESSAGE_RENDERED, (mesId) => decorateMessage(mesId));
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.MESSAGE_SWIPED, () => stopSpeaking());
    // roll 新的一条 / 重新生成 / 删除消息时，旧的一条不该继续念
    if (event_types.GENERATION_STARTED !== undefined) {
        eventSource.on(event_types.GENERATION_STARTED, () => stopSpeaking());
    }
    if (event_types.MESSAGE_DELETED !== undefined) {
        eventSource.on(event_types.MESSAGE_DELETED, () => stopSpeaking());
    }
    if (event_types.GENERATION_ENDED !== undefined) {
        // 生成结束后自动朗读（若开启），交给 MESSAGE_RECEIVED 处理，这里只确保旧任务已停
        eventSource.on(event_types.GENERATION_ENDED, () => { /* noop */ });
    }
    eventSource.on(event_types.CHAT_CHANGED, () => {
        stopSpeaking();
        setTimeout(decorateAllMessages, 400);
    });

    console.log('[EL-TTS] 扩展已加载');
});
