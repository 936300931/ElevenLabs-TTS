/*
 * ElevenLabs 本地代理（可选）
 * 作用：把浏览器请求转发到 api.elevenlabs.io，解决跨域拦截，并让 API Key 不出现在浏览器网络面板里。
 *
 * 用法（电脑或 Termux 里都行，不用装依赖）：
 *   node proxy-server.js           # 默认监听 http://127.0.0.1:8787
 *   PORT=9000 node proxy-server.js
 *
 * 然后在扩展设置里把「API 地址」改成 http://127.0.0.1:8787
 * 手机浏览器访问时，如果代理跑在电脑上，需改成电脑的局域网 IP，如 http://192.168.1.20:8787
 */

const http = require('http');
const https = require('https');

const PORT = Number(process.env.PORT || 8787);
const TARGET_HOST = 'api.elevenlabs.io';

function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, xi-api-key');
    res.setHeader('Access-Control-Max-Age', '86400');
}

const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
        cors(res);
        res.writeHead(204);
        res.end();
        return;
    }

    if (!req.url.startsWith('/v1/')) {
        cors(res);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '仅支持 /v1/* 接口' }));
        return;
    }

    const headers = {
        'xi-api-key': req.headers['xi-api-key'] || '',
        'accept': req.headers['accept'] || '*/*',
        'content-type': req.headers['content-type'] || 'application/json',
    };

    const upstream = https.request(
        {
            hostname: TARGET_HOST,
            port: 443,
            path: req.url,
            method: req.method,
            headers,
            timeout: 120000,
        },
        (upRes) => {
            cors(res);
            res.writeHead(upRes.statusCode || 502, upRes.headers);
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
    console.log('[EL-TTS proxy] 扩展里把 API 地址填成这个地址即可。');
});
