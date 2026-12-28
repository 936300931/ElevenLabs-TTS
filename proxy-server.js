/*
 * 正文朗读本地代理（可选，一般用不到）
 *
 * 什么时候用：
 *   - 浏览器直连 api.elevenlabs.io 被拦（Failed to fetch / 跨域 / 网络到不了）
 *   - 想自己再加一层转发
 *   ElevenLabs 自己返回 access-control-allow-origin: *，网络通的话浏览器直连就能用。
 *
 * 用法（电脑或 Termux 里都行，不装任何依赖）：
 *   node proxy-server.js               # 默认监听 http://127.0.0.1:8787
 *   PORT=9000 node proxy-server.js
 *
 * 路由：
 *   /v1/*           → https://api.elevenlabs.io/v1/*   （默认）
 *   /el/v1/*        → https://api.elevenlabs.io/v1/*
 *
 * 扩展里对应填：API 地址 = http://127.0.0.1:8787
 * 手机浏览器访问时，如果代理跑在电脑上，把 127.0.0.1 换成电脑的局域网 IP。
 */

const http = require('http');
const https = require('https');

const PORT = Number(process.env.PORT || 8787);

const UPSTREAM = 'api.elevenlabs.io';

function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, xi-api-key, authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
}

/** 去掉代理前缀，得到真正要请求上游的路径 */
function route(rawUrl) {
    if (rawUrl.startsWith('/el/')) {
        return rawUrl.slice('/el'.length);
    }
    if (rawUrl.startsWith('/v1/')) {
        return rawUrl;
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

    const path = route(req.url || '');
    if (!path) {
        cors(res);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '只支持 /v1/* 和 /el/* 两类路径' }));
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
            hostname: UPSTREAM,
            port: 443,
            path: path,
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
    console.log('[EL-TTS proxy] ElevenLabs → 扩展里「API 地址」填 http://127.0.0.1:' + PORT);
});
