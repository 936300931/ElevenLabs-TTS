# 正文朗读（ElevenLabs / Fish Audio）—— SillyTavern 扩展

像听小说一样把 AI 回复**整段读出来**：旁白、动作、心理描写、对白全读，只清掉 Markdown 和格式符号，不删正文内容。

支持两个服务商，随时切换：

| 服务商 | 特点 | Key 从哪来 |
| --- | --- | --- |
| ElevenLabs | 音色最多，v4 情感强，$0.08 / 千字符 | elevenlabs.io → 头像 → API Keys（`sk_` 开头） |
| Fish Audio | 有 `s3-pro-free` 免费模型（同款旗舰，$0），付费 $15 / 百万 UTF-8 字节 | fish.audio → 控制台 → API Keys |

---

## 一、朗读效果说明（默认就是全文）

默认设置下：

| 原文 | 朗读出来 |
| --- | --- |
| `*她把杯子放下，抬眼看过来。*` | 她把杯子放下，抬眼看过来。（动作照读） |
| `> “这么晚了才回来？”` | “这么晚了才回来？”（对白照读） |
| `[旁白] 屋外雨声渐渐小了。` | 屋外雨声渐渐小了。（方括号标记去掉，内容保留） |
| `**林见鹿：**` 开头的名字前缀 | 去掉，不念名字 |
| 代码块、`{{宏}}`、HTML 标签 | 跳过 |

设置面板「朗读内容」默认选 **全文照读（像听小说，推荐）**；只有手动改成「只读引号里的台词」才会只念对白。想跳过 `*斜体动作*` 才勾那个复选框，默认不勾。

「连读」勾上后，读完当前这条会自动接着读下一条 AI 回复，可以一路听下去。

---

## 二、安装：两种方式

### 方式 A：用链接安装（推荐）

SillyTavern 的「安装扩展」按钮需要一个 **Git 仓库地址**（服务端执行 `git clone`）。本扩展已发布在：

```
https://github.com/936300931/ElevenLabs-TTS
```

步骤：打开酒馆 → 点顶部扩展（积木图标）→ **Install Extension** → 粘贴上面的地址 → Install just for me → 装完重启酒馆、刷新页面。

> 想装到自己的仓库：Fork 或新建仓库上传 `manifest.json`、`index.js`、`style.css`，仓库必须是 **Public**，私有仓库 clone 会失败。

### 方式 B：一行命令装（Termux / 电脑，不需要任何账号）

先下载扩展压缩包，然后在酒馆根目录执行：

```bash
cd public/scripts/extensions/third-party
curl -L -o el.zip "<zip链接>" && unzip -o el.zip && rm el.zip
```

装完目录应该是 `public/scripts/extensions/third-party/ElevenLabs-TTS/manifest.json`，注意别多套一层文件夹。

### 方式 C：手动复制

把整个 `ElevenLabs-TTS` 文件夹复制到 `SillyTavern/public/scripts/extensions/third-party/`，重启酒馆。

---

## 三、配置

| 项 | 填什么 |
| --- | --- |
| 服务商 | ElevenLabs 或 Fish Audio，切换后各自的 Key / 音色 / 模型分开记住，不用重填 |
| 请求通道 | 保持"直连"；浏览器被拦（`Failed to fetch`）再切"经酒馆转发"，见下一小节 |
| API Key | EL：`sk_...`；Fish：fish.audio 控制台生成的 Key |
| 音色 | 填好 Key 后点「获取音色列表」选一个；Fish 可以留空 = 用账号默认音色 |

### ElevenLabs 模型

| 模型 ID | 适合 | 单次上限 |
| --- | --- | --- |
| `eleven_v4` | 情感最丰富，长篇小说、有声书首选（有付费套餐就用这个） | 10 万字符 |
| `eleven_v4_turbo` | v4 的实时版，延迟约 100ms | 10 万字符 |
| `eleven_v3` | 表现力强，情绪戏多 | 5000 字符 |
| `eleven_multilingual_v2` | 最稳、中文兼容好 | 1 万字符 |
| `eleven_flash_v2_5` | 最快、单价最低（$0.04 / 千字符） | 4 万字符 |

**注意**：v4 / v3 只接受 `stability` 和 `similarity_boost`，扩展发请求时不会带 `style` 和 `speaker boost`；v3 的 stability 会自动吸附到 0 / 0.5 / 1。列表里没有的新模型可填在「自定义模型」里。

小说口播参数建议：稳定度 0.4–0.55、相似度 0.75、风格 0–0.3、Speaker Boost 开、单段字符上限 1200（Fish 上限 2000）。

### Fish Audio 模型

| 模型 | 价格 | 说明 |
| --- | --- | --- |
| `s3-pro-free` | **$0** | 和 `s3-pro` 同一个模型，公平使用限流、不保证延迟，官方定位是测试/开发用 |
| `s3-pro` | $15 / 百万 UTF-8 字节 | 推荐付费档，80ms 级延迟 |
| `s2.1-pro` / `s2-pro` | $15 / 百万 UTF-8 字节 | 上一代，支持 83 种语言 |
| `drama-3` | $50 / 百万 UTF-8 字节 | 有声剧风格 |

**Fish 的计费口径**是按 **UTF-8 字节**算，不是字符：一个汉字 3 字节，所以 100 万字节 ≈ 33 万个汉字，`s3-pro` 折合每 10 万汉字约 ¥32（按 $1≈¥7.1）。`s3-pro-free` 不扣费。

**注意**：Fish 的免费模型是发布期福利，官方文档没写截止日期，但上一代 `s2.1-pro-free` 已在 2026-11-30 下线，所以别把它当长期方案；商用要换 `s3-pro`。

### 「请求通道」是什么

| 通道 | 含义 | 什么时候用 |
| --- | --- | --- |
| 直连 | 浏览器直接请求服务商 | 默认，网络通就能用 |
| 经酒馆转发 `/proxy` | 请求发到**酒馆自己的**同源转发口，由酒馆的 Node 服务端访问上游 | 浏览器被跨域/安全策略拦下时（Fish 直连常被 CORS 拦，遇到就切这个） |

原理：酒馆内置 CORS 代理中间件（源码 `src/middleware/corsProxy.js`，路由 `app.use('/proxy/:url(*)')`）。把完整目标地址整段编码挂在 `/proxy/` 后面，就变成同源请求：

```
/proxy/https%3A%2F%2Fapi.fish.audio%2Fv1%2Ftts
```

扩展会自动补酒馆要求的 CSRF 头（`X-CSRF-Token`），并剔掉酒馆 Basic 登录带来的 `Authorization: Basic …`（它会顶掉你的 Key；Fish 自己用 `Authorization: Bearer`，所以这条剔除只在 Basic 时才动手，不影响 Fish）。

**前提**：酒馆 `config.yaml` 里 `enableCorsProxy: true`（新版本默认 `false`），或启动时加 `--corsProxy`。这条路不能"翻墙"——真正出网的是酒馆服务器。

---

## 四、使用

- **单条朗读**：消息按钮栏的小喇叭，点一下从这条开头读到尾（旁白、动作、台词全读）。
- **暂停 / 继续**：读的时候小喇叭变成暂停图标，点一下暂停（停在当前这句），再点一下接着读；右下角浮动条也有「暂停」。
- **停止**：右下角浮动条的「停止」，或设置面板里的「停止朗读」。停止会立刻掐掉所有音频，不会再把后面的分段读出来。
- **自动朗读**：勾「新回复自动朗读」。
- **连读**：勾「连读」，读完自动接下一条。

长回复按句切段，边播边预取下一段，段间几乎不断。播放倍速、音量是本地调节，不额外消耗额度。

### 更新日志

- **v1.9.0**：新增 **Fish Audio** 服务商（`s3-pro-free` / `s3-pro` / `s2.1-pro` / `s2-pro` / `drama-3`）。顶部加「服务商」下拉，两家的 Key、地址、音色、模型**分开保存**，切换不丢；Fish 走 `POST /v1/tts`（鉴权 `Authorization: Bearer`，模型放在请求头 `model`），返回同样是 mp3，播放逻辑一行没改；Fish 音色可留空用账号默认音色，也可点「获取音色列表」拉 `/v1/model`；401/402/429 给出 Fish 专属提示；`proxy-server.js` 增加 `/fish/v1/*` 路由（Fish 的 API 地址填 `http://127.0.0.1:8787/fish`）。
- **v1.8.0**：移除 Breeze Blue（太贵）。删掉服务商切换、Breeze Key / 节点 / 模型与计费逻辑、`proxy-server.js` 的 `/breeze*` 路由；升级时自动清掉旧设置里的 Breeze Key 与 `voc_` 音色。保留「请求通道」与「自检 Key」。
- **v1.7.1**：新增「自检 Key」，打印 Key 指纹（前缀、长度、是否带空格/引号/中文、是否 `sk_` 开头），并用两种鉴权头各探一次；转发时剔除酒馆 Basic 登录的 `Authorization`。
- **v1.7.0**：新增「请求通道」（直连 / 经酒馆转发 `/proxy`）。
- **v1.6.0**：Breeze 节点下拉 + 自建代理路由。（v1.8.0 起移除）
- **v1.5.0**：新增 Breeze Blue 服务商。（v1.8.0 起移除）
- **v1.4.0**：修掉「按停止还在读 / 翻到下一条还在读上一条」——停止时先硬停音频再取消任务（旧逻辑顺序颠倒，音频被提前摘掉就掐不到）；音频与停止钩子全页共享；换条/开始生成/删除消息也自动停；新增「诊断」。
- **v1.3.0**：新增 `eleven_v4` / `eleven_v4_turbo`（含 v3/v4 参数兼容）与「自定义模型」。
- **v1.2.0**：重写播放控制，暂停真停、停止真掐。
- **v1.1.0**：默认全文照读，新增连读。

---

## 五、跨域 / 网络异常

按顺序试这两条：

1. **切通道**：设置面板「请求通道」→ "经酒馆转发 /proxy"（前提 `enableCorsProxy: true`）。
2. **自建代理**：在能出网的电脑/Termux 上跑附带的 `proxy-server.js`：

```bash
cd .../ElevenLabs-TTS
node proxy-server.js
```

| 服务商 | 代理跑起来后「API 地址」填 |
| --- | --- |
| ElevenLabs | `http://127.0.0.1:8787` |
| Fish Audio | `http://127.0.0.1:8787/fish` |

代理在电脑上、手机局域网访问时，把 `127.0.0.1` 换成电脑的局域网 IP。

想快速判断通道通不通：点 **诊断**，走转发时会自动探测 `/proxy/` 并告诉你结果。

## 六、常见报错

| 现象 | 处理 |
| --- | --- |
| 401 / `invalid_api_key` | 点「**自检 Key**」看指纹和状态码（EL 会试两种头，Fish 只认 Bearer） |
| 402 / quota_exceeded | ElevenLabs 免费字符用完；Fish 则是余额不足——充值或切回 `s3-pro-free` |
| 429（Fish） | 免费模型限流：调大「单段字符上限」、或稍等几秒再点 |
| 422 voice_id | Voice ID 不对，重新选 |
| 没声音也没报错 | 安卓自动播放限制，先手点一次喇叭；检查媒体音量 |
| 和自带 TTS 抢播 | 关掉自带 TTS 的自动生成 |
| 点「停止」还有声音 | 点「诊断」：若「页面 audio 在播」但本扩展音频为 0，是酒馆自带 TTS 在念 |
| 提示「检测到重复安装」 | 两个目录各装了一份，删掉其中一个再硬刷新 |
| 更新后行为没变 | `Ctrl+Shift+R` 硬刷新，或重启酒馆 |
| `CORS proxy is disabled` | `config.yaml` 里 `enableCorsProxy: true`，或启动加 `--corsProxy` |
| 转发报 400 Unauthorized | 其实是上游 401（酒馆把 401 改写成 400）：Key 不对或音色没权限 |

## 七、接口速查

### ElevenLabs

| 项目 | 值 |
| --- | --- |
| Base URL | `https://api.elevenlabs.io` |
| 合成 | `POST /v1/text-to-speech/{voice_id}?output_format=mp3_44100_128` |
| 鉴权 | 头 `xi-api-key: sk_...` |
| 请求体 | `{"text":"...","model_id":"eleven_v4","voice_settings":{"stability":0.5,"similarity_boost":0.75}}` |
| 音色列表 | `GET /v1/voices` |
| 额度 | `GET /v1/user/subscription` |
| 计费参考 | 每百万字符：v4 / v3 / v2 约 $80，Flash / v4 Turbo 约 $40 |

### Fish Audio

| 项目 | 值 |
| --- | --- |
| Base URL | `https://api.fish.audio` |
| 合成 | `POST /v1/tts` |
| 鉴权 | 头 `Authorization: Bearer <Key>` + 头 `model: s3-pro-free` |
| 请求体 | `{"text":"...","reference_id":"<音色ID，可省>","format":"mp3","mp3_bitrate":128,"chunk_length":200,"normalize":true}` |
| 返回 | 音频二进制（mp3/wav/opus），不带 JSON 包装 |
| 音色列表 | `GET /v1/model?page_size=100` → `items[]._id` / `items[].title` |
| 计费 | `s3-pro` / `s2.1-pro` / `s2-pro` $15、`s3-pro-free` $0、`drama-3` $50，单位都是「百万 UTF-8 字节」 |

## 八、说明

SillyTavern 自带 TTS 也支持 ElevenLabs，但正文清洗规则不可控（动作、Markdown、括号标记都会念进去或念错）。这个扩展的价值在清洗规则、按条点读、连读、断句切块、双服务商切换和本地代理。
