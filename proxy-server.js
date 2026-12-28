/*
 * 正文朗读本地代理（可选，一般用不到）
 *
 * 什么时候用：
 *   - ElevenLabs 官方接口在浏览器里被跨域拦了（Failed to fetch）
 *   - 想自己再加一层转发 / 换签名
 *   Breeze Blue（api.breezeblue.cn）已经开放跨域，浏览器可以直连，不需要这个代理。
 *
 * 用法（电脑或 Termux 里都行，不装任何依赖）：
 *   node proxy-server.js               # 默认监听 http://127.0.0.1:8787
 *   PORT=9000 node proxy-server.js
 *
 * 路由：
 *   /v1/*           → https://api.elevenlabs.io/v1/*   （兼容旧设置，默认）
 *   /el/v1/*        → https://api.elevenlabs.io/v1/*
 *   /breeze/*       → https://api.breezeblue.cn/*      （国内节点）
 *   /breeze-global/*→ https://api.breeze.blue/*        （国际站，给没开跨域的节点用）
 *
 * 扩展里对应填：
 *   ElevenLabs：API 地址 = http://127.0.0.1:8787
 *   Breeze    ：Breeze 节点选「自定义 / 代理地址」
 *               国内走代理填 http://127.0.0.1:8787/breeze
 *               国际站走代理填 http://127.0.0.1:8787/breeze-global
 * 手机浏览器访问时，如果代理跑在电脑上，把 127.0.0.1 换成电脑的局域网 IP。
 */

const http = require('http');
const https = require('https');

const PORT = Number(process.env.PORT || 8787);

const UPSTREAMS = {
    eleven: 'api.elevenlabs.io',
    breeze: 'api.breezeblue.cn',
    breezeGlobal: 'api.breeze.blue',
};

function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, xi-api-key, authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
}

/** 决定把请求转发到哪台服务器，以及去掉前缀后的路径 */
function route(rawUrl) {
    // 注意顺序：/breeze-global/ 必须先判，否则会被 /breeze/ 吃掉
    if (rawUrl.startsWith('/breeze-global/')) {
        return { host: UPSTREAMS.breezeGlobal, path: rawUrl.slice('/breeze-global'.length) };
    }
    if (rawUrl.startsWith('/breeze/')) {
        return { host: UPSTREAMS.breeze, path: rawUrl.slice('/breeze'.length) };
    }
    if (rawUrl.startsWith('/el/')) {
        return { host: UPSTREAMS.eleven, path: rawUrl.slice('/el'.length) };
    }
    if (rawUrl.startsWith('/v1/')) {
        return { host: UPSTREAMS.eleven, path: rawUrl };
    }
    return null;
}

const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
        cors(res);
        res.writeHead(204);
        res.end();
        return;
    }

    const target = route(req.url || '');
    if (!target) {
        cors(res);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '只支持 /v1/*、/el/*、/breeze/*、/breeze-global/* 四类路径' }));
        return;
    }

    const headers = {
        'xi-api-key': req.headers['xi-api-key'] || '',
        'accept': req.headers['accept'] || '*/*',
        'content-type': req.headers['content-type'] || 'application/json',
    };
    if (req.headers['authorization']) headers['authorization'] = req.headers['authorization'];

    const upstream = https.request(
        {
            hostname: target.host,
            port: 443,
            path: target.path,
            method: req.method,
            headers,
            timeout: 120000,
        },
        (upRes) => {
            cors(res);
            res.writeHead(upRes.statusCode || 502, {
                'content-type': upRes.headers['content-type'] || 'application/octet-stream',
            });
            upRes.pipe(res);
        },
    );

    upstream.on('timeout', () => {
        upstream.destroy(new Error('上游超时'));
    });

    upstream.on('error', (err) => {
        cors(res);
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ error: '代理转发失败', detail: String(err && err.message ? err.message : err) }));
    });

    req.pipe(upstream);
});

server.listen(PORT, '0.0.0.0', () => {
    console.log('[EL-TTS proxy] 已启动：http://127.0.0.1:' + PORT);
    console.log('[EL-TTS proxy] ElevenLabs → API 地址填 http://127.0.0.1:' + PORT);
    console.log('[EL-TTS proxy] Breeze 国内 → Breeze 节点选「自定义」填 http://127.0.0.1:' + PORT + '/breeze');
    console.log('[EL-TTS proxy] Breeze 国际 → Breeze 节点选「自定义」填 http://127.0.0.1:' + PORT + '/breeze-global');
});
