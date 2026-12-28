/*
 * ElevenLabs 正文朗读 —— SillyTavern 第三方扩展
 * 功能：把 AI 回复的正文清洗成适合朗读的纯文本，调用 ElevenLabs / Fish Audio 的 TTS 接口分段合成并顺序播放。
 * 依赖：SillyTavern 1.10+ ；一个 ElevenLabs Key 或一个 Fish Audio Key。
 */

import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';
// 同一模块再导一次命名空间：只为安全地拿 getRequestHeaders（酒馆转发要用 CSRF 头），
// 老版本酒馆没有这个导出时也不会让整个扩展崩掉。
import * as StCore from '../../../../script.js';

const MODULE_NAME = 'elevenlabs-tts';
const EXT_NAME = '正文朗读';

const defaultSettings = {
    provider: 'elevenlabs',   // elevenlabs | fish
    apiKey: '',
    baseUrl: 'https://api.elevenlabs.io',
    voiceId: '',
    voiceName: '',
    // ---- Fish Audio（和 ElevenLabs 的设置分开存，切换服务商不用重新填） ----
    fishKey: '',
    fishBase: 'https://api.fish.audio',
    fishModel: 's3-pro-free',
    fishVoiceId: '',
    fishVoiceName: '',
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

    // 从旧版本（曾支持 Breeze Blue）升级上来：清掉 Breeze 的 Key / 音色，避免拿 voc_ 开头的
    // Breeze 音色去请求 ElevenLabs 而报 422；顺手删掉残留字段，保持设置干净。
    if (s.provider === 'breeze' || s.breezeKey || s.breezeBaseUrl || s.breezeVoiceId) {
        s.voiceId = '';
        s.voiceName = '';
        if (s.provider === 'breeze') s.provider = 'elevenlabs';
    }
    for (const k of ['breezeKey', 'breezeBaseUrl', 'breezeModel', 'breezeVoiceId', 'breezeVoiceName', 'elVoiceId', 'elVoiceName']) {
        if (k in s) delete s[k];
    }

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
const FISH_BASE = 'https://api.fish.audio';

function activeProvider(s) {
    return String((s && s.provider) || 'elevenlabs') === 'fish' ? 'fish' : 'elevenlabs';
}
function isFish(s) {
    return activeProvider(s) === 'fish';
}

/* ---- 请求通道：直连 / 酒馆转发 ----
 * 酒馆（SillyTavern）自带一个同源转发口：把完整目标地址编码后挂在 /proxy/ 后面，
 * 由酒馆的 Node 服务端去请求上游，浏览器这边是同源请求，不存在跨域问题。
 * 一般用不上（ElevenLabs 自己开了跨域），个别环境浏览器被拦时可以用它绕过去。
 * 前提：酒馆 config.yaml 里 enableCorsProxy: true。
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
    // Authorization: Basic xxx。这个头转发到上游会被服务商当成鉴权凭证，
    // 结果就是明明 Key 填对了也回 401。我们统一用 xi-api-key，所以把 Basic 那条删掉；
    // 用户自己填的 Bearer 不动。
    for (const k of Object.keys(merged)) {
        if (k.toLowerCase() === 'authorization' && /^basic\s/i.test(String(merged[k]))) {
            delete merged[k];
        }
    }

    await ensureTavernHeaders(merged);
    return { url: tavernUrl(fullUrl), headers: merged };
}

/** Key 指纹：只显示前缀和长度，够判断“填没填、复制对不对”，又不会泄露 Key */
function keyFingerprint(s) {
    const fish = isFish(s);
    const who = fish ? 'Fish Key' : 'API Key';
    const raw = String((fish ? s.fishKey : s.apiKey) || '');
    const key = raw.trim();
    if (!key) return who + ' 是空的（没填，或没保存住）';

    const issues = [];
    if (raw !== key) issues.push('首尾有空格');
    if (/[\u4e00-\u9fa5]/.test(key)) issues.push('含中文');
    if (/["'“”‘’]/.test(key)) issues.push('含引号');
    if (fish) {
        if (/^sk_/.test(key)) issues.push('这是 ElevenLabs 的 Key，Fish 要用 fish.audio 控制台发的 Key');
    } else {
        if (/^brz_/.test(key)) issues.push('这是 Breeze 的 Key，本版本已移除 Breeze');
        else if (!/^sk_/.test(key)) issues.push('不是 sk_ 开头');
    }

    const head = key.slice(0, 8);
    return who + ' = ' + head + '…（共 ' + key.length + ' 位' + (issues.length ? '，' + issues.join('、') : '') + '）';
}

function normalizeBase(baseUrl, fallback) {
    const fb = fallback || EL_BASE;
    const base = String(baseUrl || fb).trim().replace(/\/+$/, '');
    return base || fb;
}

/** 当前要用的 Key */
function activeKey(s) {
    return String((isFish(s) ? s.fishKey : s.apiKey) || '').trim();
}

/** 当前要用的 Base URL */
function activeBase(s) {
    return normalizeBase(isFish(s) ? s.fishBase : s.baseUrl, isFish(s) ? FISH_BASE : EL_BASE);
}

/** 当前服务商的音色 ID（ElevenLabs 必填；Fish 留空=用默认音色） */
function activeVoiceId(s) {
    return String((isFish(s) ? s.fishVoiceId : s.voiceId) || '').trim();
}

/** 单段字符上限：ElevenLabs 各模型都能吃几千字符；Fish 官方没写死，按 2000 留余量 */
function maxCharsFor(s) {
    return isFish(s) ? 2000 : 3000;
}

function buildHeaders(s) {
    if (isFish(s)) {
        // Fish 的模型是放在请求头 model 里的，鉴权用 Bearer
        return {
            'Authorization': 'Bearer ' + activeKey(s),
            'model': String(s.fishModel || 's3-pro-free'),
        };
    }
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
        return '这个酒馆没有 /proxy/ 转发口（旧版本或 TauriTavern 之类）。把「请求通道」切回"直连"，或自己跑 proxy-server.js 并把「API 地址」填成 http://127.0.0.1:8787';
    }
    if (res.status === 400 && /^unauthori[sz]ed$/i.test(res.statusText || '') && useTavernProxy(s || {})) {
        return 'HTTP 401：API Key 不对、或这个音色没有权限（经酒馆转发时，401 会被显示成 400 Unauthorized）。本次发送的是「' + keyFingerprint(s || {}) + '」';
    }
    if (res.status === 401) {
        let code = '';
        try { const d = JSON.parse(raw || '{}'); code = (d && d.code) || d.message || ''; } catch (e) { /* ignore */ }
        return 'HTTP 401' + (code ? ' ' + code : '') + '：服务端没认这个 Key。本次发送的是「' + keyFingerprint(s || {}) +
            '」。常见原因：① Key 没填或没保存住；② Key 已删除/重置；③ 复制不全、带空格或引号；④ 免费额度用完的账号有时也回 401/402';
    }
    if (res.status === 402 && isFish(s || {})) {
        return 'HTTP 402：Fish 账户余额不够了。去 fish.audio 充值，或把模型切回 s3-pro-free（免费模型不扣费）';
    }
    if (res.status === 429 && isFish(s || {})) {
        return 'HTTP 429：请求太密被 Fish 限流了（s3-pro-free 是公平使用限流）。把「单段字符上限」调大一点、或稍等几秒再点朗读';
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
    const who = isFish(s) ? 'Fish Audio（api.fish.audio）' : 'ElevenLabs';

    if (useTavernProxy(s)) {
        return '连不上 ' + base + '（已经走酒馆转发）。先刷新一下酒馆页面；如果还不行，检查酒馆是否在运行、以及 config.yaml 里 enableCorsProxy 是否为 true';
    }
    if (!viaProxy) {
        return '连不上 ' + base + '。要么是网络到不了 ' + who + '，要么是跨域被拦。两个办法：① 把「请求通道」切成"经酒馆转发（/proxy）"（要求酒馆能出网）；② 自己跑 proxy-server.js，把「API 地址」改成 http://127.0.0.1:8787（代理机器要能出网）';
    }
    return raw + '（检查代理地址、端口，以及 proxy-server.js 是否还在运行）';
}

function checkReady(s) {
    if (!activeKey(s)) {
        if (isFish(s)) notify('请先填写 Fish Audio API Key（fish.audio → 控制台 → API Keys）', 'error');
        else notify('请先填写 ElevenLabs API Key（elevenlabs.io → 头像 → API Keys，sk_ 开头）', 'error');
        return false;
    }
    // Fish 不填音色就用账号默认音色，所以只有 ElevenLabs 强制要 Voice ID
    if (!isFish(s) && !String(s.voiceId || '').trim()) {
        notify('请先选择或填写 Voice ID', 'error');
        return false;
    }
    return true;
}

/** 实际使用的模型 ID：填了自定义就用自定义 */
function resolveModel(s) {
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
    if (isFish(s)) return await fetchFishChunk(text, s);

    const model = resolveModel(s);
    const voice = encodeURIComponent(String(s.voiceId).trim());

    const url = activeBase(s) + '/v1/text-to-speech/' + voice + '?output_format=mp3_44100_128';
    const req = await prepareRequest(url, s, {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
    });

    const body = {
        text: text,
        model_id: model,
        voice_settings: buildVoiceSettings(s, model),
    };
    if (String(s.languageCode || '').trim()) {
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

/**
 * Fish Audio 合成一段：POST {base}/v1/tts
 * 返回的是音频二进制（默认 mp3），和 ElevenLabs 一模一样，后面的播放逻辑不用改。
 * 鉴权 Bearer + 请求头 model；model 用 s3-pro-free 就不扣费（公平使用限流、不保证延迟）。
 */
async function fetchFishChunk(text, s) {
    const model = String(s.fishModel || 's3-pro-free');
    const url = activeBase(s) + '/v1/tts';
    const req = await prepareRequest(url, s, {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
    });

    const body = {
        text: text,
        format: 'mp3',
        mp3_bitrate: 128,
        chunk_length: 200,
        normalize: true,
    };
    const voice = activeVoiceId(s);
    if (voice) body.reference_id = voice;

    const res = await fetch(req.url, {
        method: 'POST',
        headers: Object.assign({
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg',
            'model': model,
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
    btn.title = '朗读这条消息（' + (isFish(getSettings()) ? 'Fish Audio' : 'ElevenLabs') + '）';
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
      <b>正文朗读（ElevenLabs / Fish）</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">

      <div class="el-row">
        <label for="el_provider">服务商</label>
        <select id="el_provider" class="text_pole">
          <option value="elevenlabs">ElevenLabs（音色最全，$0.08/千字符）</option>
          <option value="fish">Fish Audio（有免费模型 s3-pro-free）</option>
        </select>
      </div>

      <div class="el-row">
        <label for="el_channel">请求通道</label>
        <select id="el_channel" class="text_pole">
          <option value="direct">直连（浏览器直接请求服务商）</option>
          <option value="tavern">经酒馆转发 /proxy（浏览器被拦时用）</option>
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
      <div class="el-row" id="el_model_fish_row" style="display:none">
        <label for="el_fish_model">模型</label>
        <select id="el_fish_model" class="text_pole">
          <option value="s3-pro-free">s3-pro-free（同款旗舰，$0，公平使用限流）</option>
          <option value="s3-pro">s3-pro（付费，$15/百万字节）</option>
          <option value="s2.1-pro">s2.1-pro（付费，$15/百万字节）</option>
          <option value="s2-pro">s2-pro（付费，$15/百万字节）</option>
          <option value="drama-3">drama-3（有声剧，$50/百万字节）</option>
        </select>
      </div>
      <small class="el-hint" id="el_provider_hint">v4 / v3 只吃 stability 和 similarity 两个参数，风格 style、Speaker Boost 会被忽略（不会报错）。</small>

      <div class="el-grid" id="el_el_sliders">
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
      </div>

      <div class="el-grid">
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
      <label class="checkbox_label" id="el_speaker_boost_row" for="el_speaker_boost">
        <input id="el_speaker_boost" type="checkbox">
        <span>Speaker Boost（人声更清晰）</span>
      </label>

      <small class="el-hint">
        每条消息按钮栏的小喇叭：第一下开始读（旁白、动作、台词全读），读的时候图标变成暂停，再点一下暂停，暂停时图标变回播放，点一下接着读。<br>
        右下角浮动条有「暂停 / 停止」两个按钮，读长段落时用它最省事。<br>
        想一口气听下去，勾上「连读」，读完当前这条会自动接着读下一条 AI 回复。<br>
        <b>连不上怎么办</b>：国内直连 api.elevenlabs.io 经常被墙，api.fish.audio 也可能被跨域拦。两个办法：① 把「请求通道」切成"经酒馆转发 /proxy"（要求你的酒馆服务器能出网）；② 在能出网的电脑/Termux 上跑附带的 proxy-server.js，把「API 地址」填成 http://127.0.0.1:8787。
      </small>
    </div>
  </div>
</div>`;

function loadSettingsUI() {
    const s = getSettings();
    $('#el_channel').val(useTavernProxy(s) ? 'tavern' : 'direct');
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

    updateProviderUI();
}

/** 补默认地址、同步提示文案 */
function updateProviderUI() {
    const s = getSettings();

    if (!String(s.baseUrl || '').trim()) {
        s.baseUrl = EL_BASE;
    }
    if (!String(s.fishBase || '').trim()) {
        s.fishBase = FISH_BASE;
    }

    const fish = isFish(s);
    $('#el_provider').val(fish ? 'fish' : 'elevenlabs');
    $('#el_api_key_row label').text(fish ? 'Fish Key' : 'API Key');
    $('#el_api_key')
        .val(fish ? String(s.fishKey || '') : String(s.apiKey || ''))
        .attr('placeholder', fish ? 'fish.audio 控制台生成的 API Key' : 'sk_xxxxxxxxxxxxxxxx');
    $('#el_base_url')
        .val(activeBase(s))
        .attr('placeholder', fish ? FISH_BASE : EL_BASE);
    $('#el_voice_id')
        .val(activeVoiceId(s))
        .attr('placeholder', fish ? '留空=用账号默认音色，或填音色 ID' : '例如 21m00Tcm4TlvDq8ikWAM');

    // 音色下拉只放当前服务商记住的那一个，避免把 EL 的 voice_id 发给 Fish
    const sel = $('#el_voice_select');
    sel.empty();
    const vid = activeVoiceId(s);
    const vname = fish ? s.fishVoiceName : s.voiceName;
    if (vid) sel.append(new Option(vname || vid, vid));
    else sel.append(new Option(fish ? '（留空则用默认音色，点按钮可拉列表）' : '（先填 API Key，再点“获取音色列表”）', ''));
    sel.val(vid || '');

    $('#el_model_row, #el_model_custom_row, #el_el_sliders, #el_speaker_boost_row').toggle(!fish);
    $('#el_model_fish_row').toggle(fish);
    $('#el_fish_model').val(String(s.fishModel || 's3-pro-free'));

    $('#el_provider_hint').text(fish
        ? 'Fish：s3-pro-free 和 s3-pro 是同一个模型，免费版按公平使用限流、不保证延迟，仅供测试；商用请切 s3-pro。'
        : 'v4 / v3 只吃 stability 和 similarity 两个参数，风格 style、Speaker Boost 会被忽略（不会报错）。');
}

/** 自检：酒馆的 /proxy/ 转发口到底能不能用（挑一个不需要 Key 也会回话的地址探一下） */
async function probeTavernProxy() {
    const s = getSettings();
    const target = activeBase(s) + (isFish(s) ? '/v1/model?page_size=1' : '/v1/models');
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
        if (d.character_count !== undefined && d.character_limit !== undefined) {
            extra = '已用 ' + d.character_count + ' / ' + d.character_limit + ' 字符';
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
    const channelTip = useTavernProxy(s) ? '（经酒馆转发）' : '（直连）';

    if (!key) {
        notify((isFish(s) ? 'Fish Key' : 'ElevenLabs Key') + ' 还没填 → 先填上再自检', 'error', 10000);
        return;
    }

    // Fish：只有 Bearer 一种鉴权，问一下音色列表就知道 Key 行不行
    if (isFish(s)) {
        try {
            const r = await probeWithHeaders(base + '/v1/model?page_size=1', s, { 'Authorization': 'Bearer ' + key });
            const ok = r.status === 200;
            notify('Fish 自检：' + (ok ? 'Bearer → 200，Key 可用' : 'Bearer → ' + r.status + (r.code ? ' ' + r.code : '') + (r.extra ? '（' + r.extra + '）' : '')) +
                '。' + keyFingerprint(s) + '，地址 ' + base + channelTip, ok ? 'success' : 'warning', 16000);
        } catch (err) {
            notify('Fish 自检失败：' + explainNetworkError(s, err), 'error', 12000);
        }
        return;
    }

    const lines = [
        'ElevenLabs',
        '地址 ' + base + channelTip,
        keyFingerprint(s),
    ];
    const voicesUrl = base + '/v1/voices';
    const meUrl = base + '/v1/user/subscription';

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
    const fish = isFish(s);
    if (!activeKey(s)) {
        notify(fish ? '请先填写 Fish Audio API Key（fish.audio → 控制台 → API Keys）' : '请先填写 ElevenLabs API Key（sk_ 开头）', 'error');
        return;
    }
    const btn = $('#el_refresh_voices');
    btn.text('获取中…');
    try {
        const url = activeBase(s) + (fish ? '/v1/model?page_size=100' : '/v1/voices');
        const req = await prepareRequest(url, s, { 'Accept': 'application/json' });
        const res = await fetch(req.url, { headers: req.headers });
        if (!res.ok) throw new Error(await readError(res, s));
        const data = await res.json();

        const sel = $('#el_voice_select');
        sel.empty();
        sel.append(new Option(fish ? '（留空 = 用账号默认音色）' : '（选择音色）', ''));

        let count = 0;
        if (fish) {
            const voices = (data && (data.items || data.models)) || [];
            for (const v of voices) {
                const id = v._id || v.id;
                if (!id) continue;
                const langs = Array.isArray(v.languages) && v.languages.length ? '（' + v.languages.slice(0, 3).join('/') + '）' : '';
                sel.append(new Option((v.title || v.name || id) + langs, id));
                count++;
            }
        } else {
            const voices = (data && data.voices) || [];
            for (const v of voices) {
                const labels = v.labels || {};
                const extra = [labels.accent, labels.gender, v.category].filter(Boolean).join(' · ');
                sel.append(new Option((v.name || v.voice_id) + (extra ? '（' + extra + '）' : ''), v.voice_id));
                count++;
            }
        }
        if (activeVoiceId(s)) sel.val(activeVoiceId(s));

        notify('已获取 ' + count + ' 个音色', 'success');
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

    if (isFish(s)) {
        notify('Fish 按量计费（$15 / 百万 UTF-8 字节，s3-pro-free 不扣费），余额和用量在 fish.audio 控制台看；这个扩展不查它的账单', 'info', 9000);
        return;
    }

    try {
        const q = await prepareRequest(activeBase(s) + '/v1/user/subscription', s, { 'Accept': 'application/json' });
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
        const v = String($(this).val() || 'elevenlabs') === 'fish' ? 'fish' : 'elevenlabs';
        s.provider = v;
        saveSettingsDebounced();
        updateProviderUI();
        notify(v === 'fish'
            ? '已切到 Fish Audio：模型默认 s3-pro-free（不扣费）'
            : '已切回 ElevenLabs', 'info', 6000);
    });

    $('#el_channel').on('change', function () {
        const v = String($(this).val() || 'direct');
        s.proxyMode = v === 'tavern' ? 'tavern' : 'direct';
        saveSettingsDebounced();
        if (v === 'tavern') {
            notify('已切到「经酒馆转发」：请求由酒馆服务端发出。正在自检通道…', 'info', 6000);
            probeTavernProxy();
        } else {
            notify('已切回直连：浏览器直接请求 ' + (isFish(s) ? 'api.fish.audio' : 'api.elevenlabs.io'), 'info', 7000);
        }
    });

    $('#el_api_key').on('input', function () {
        const val = String($(this).val() || '').trim();
        if (isFish(s)) s.fishKey = val;
        else s.apiKey = val;
        saveSettingsDebounced();
    });
    $('#el_base_url').on('input', function () {
        const val = String($(this).val() || '').trim();
        if (isFish(s)) s.fishBase = val || FISH_BASE;
        else s.baseUrl = val || EL_BASE;
        saveSettingsDebounced();
    });
    $('#el_voice_id').on('input', function () {
        const val = String($(this).val() || '').trim();
        if (isFish(s)) s.fishVoiceId = val;
        else s.voiceId = val;
        saveSettingsDebounced();
    });
    $('#el_voice_select').on('change', function () {
        const id = String($(this).val() || '');
        const name = $(this).find('option:selected').text();
        if (isFish(s)) {
            s.fishVoiceId = id;
            s.fishVoiceName = id ? name : '';
        } else {
            if (!id) return;
            s.voiceId = id;
            s.voiceName = name;
        }
        $('#el_voice_id').val(id);
        saveSettingsDebounced();
    });
    $('#el_model').on('change', function () {
        s.modelId = String($(this).val() || 'eleven_multilingual_v2');
        saveSettingsDebounced();
    });
    $('#el_fish_model').on('change', function () {
        s.fishModel = String($(this).val() || 's3-pro-free');
        saveSettingsDebounced();
        notify(s.fishModel === 's3-pro-free' ? 'Fish 免费模型：不扣费，限流排队' : 'Fish 付费模型：' + s.fishModel + '（$15/百万 UTF-8 字节）', 'info', 6000);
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
    if (!activeKey(s)) return;
    if (!isFish(s) && !String(s.voiceId || '').trim()) return;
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
