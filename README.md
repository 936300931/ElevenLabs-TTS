# ElevenLabs 正文朗读（SillyTavern 扩展）

像听小说一样把 AI 回复**整段读出来**：旁白、动作、心理描写、对白全读，只清掉 Markdown 和格式符号，不删正文内容。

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

> 想装到自己的仓库：Fork 或新建仓库上传这三个文件（`manifest.json`、`index.js`、`style.css`），仓库必须是 **Public**，私有仓库 clone 会失败。

### 方式 B：一行命令装（Termux / 电脑，不需要任何账号）

先下载扩展压缩包，然后在酒馆根目录执行：

```bash
cd public/scripts/extensions/third-party
# 把 <zip链接> 换成压缩包地址
curl -L -o el.zip "<zip链接>" && unzip -o el.zip && rm el.zip
```

装完目录应该是：

```
public/scripts/extensions/third-party/ElevenLabs-TTS/manifest.json
```

注意别出现 `ElevenLabs-TTS/ElevenLabs-TTS/manifest.json` 这种多套一层的情况。

### 方式 C：手动复制

把整个 `ElevenLabs-TTS` 文件夹复制到 `SillyTavern/public/scripts/extensions/third-party/`，重启酒馆。

---

## 三、配置（填 3 个值）

| 项 | 填什么 |
| --- | --- |
| 请求通道 | 保持"直连"；浏览器被拦（`Failed to fetch`）再切"经酒馆转发"，见下一小节 |
| API Key | `sk_...`（elevenlabs.io → 头像 → API Keys → 创建） |
| 音色 | 填好 Key 后点「获取音色列表」选一个，或直接填 Voice ID |

### 选音色、挑模型

1. **API Key**：elevenlabs.io 登录 → 头像 → API Keys → 创建，形如 `sk_...`。
2. 点 **获取音色列表** → 选一个音色（多语言模型下中文都能读）。
3. **模型**：见下表，选好一次就会记住。

| 模型 ID | 适合 | 单次上限 |
| --- | --- | --- |
| `eleven_v4` | 情感最丰富，长篇小说、有声书首选（有付费套餐就用这个） | 10 万字符 |
| `eleven_v4_turbo` | v4 的实时版，延迟约 100ms，想立刻出声选它 | 10 万字符 |
| `eleven_v3` | 表现力强，情绪戏多 | 5000 字符 |
| `eleven_multilingual_v2` | 最稳、最不容易抽，中文兼容好 | 1 万字符 |
| `eleven_flash_v2_5` | 最快、单价最低，试听省钱用 | 4 万字符 |

**注意**：v4 / v3 只接受 `stability` 和 `similarity_boost` 两个参数，扩展在发请求时不会带 `style` 和 `speaker boost`（带了也会被忽略）；v3 的 stability 会被自动吸附到 0 / 0.5 / 1 三档。列表里没有的新模型，可以填在「自定义模型」框里直接用它的 model_id。

小说口播参数建议：稳定度 0.4–0.55、相似度 0.75、风格 0–0.3、Speaker Boost 开、单段字符上限 1200。

省钱的现成开关：把模型切成 `eleven_flash_v2_5` 或 `eleven_v4_turbo`，单价直接砍一半；再用「查询额度」盯着剩余字符。

### 「请求通道」是什么

设置面板第一行是 **请求通道**：

| 通道 | 含义 | 什么时候用 |
| --- | --- | --- |
| 直连 | 浏览器直接请求 `api.elevenlabs.io` | 默认，网络通就能用（ElevenLabs 本身允许跨域） |
| 经酒馆转发 `/proxy` | 请求发到**酒馆自己的**同源转发口，由酒馆的 Node 服务端去访问上游 | 浏览器被跨域/安全策略拦下时 |

原理：酒馆内置了 CORS 代理中间件（源码 `src/middleware/corsProxy.js`，路由 `app.use('/proxy/:url(*)')`）。把完整目标地址整段编码挂在 `/proxy/` 后面，就变成同源请求，不吃浏览器跨域限制：

```
/proxy/https%3A%2F%2Fapi.elevenlabs.io%2Fv1%2Ftext-to-speech%2F21m00Tcm4TlvDq8ikWAM%3Foutput_format%3Dmp3_44100_128
```

扩展会自动补上酒馆要求的 CSRF 头（`X-CSRF-Token`，取自酒馆的 `getRequestHeaders()`），并剔掉酒馆 Basic 登录带来的 `Authorization: Basic …`（它会顶掉你的 Key）。这个头酒馆转发时会剔除，不会带到 ElevenLabs。

**前提**：酒馆 `config.yaml` 里 `enableCorsProxy: true`（新版本默认 `false`），或启动时加 `--corsProxy`。

注意：这条路不能"翻墙"——真正出网的是酒馆服务器，酒馆服务器连不上 ElevenLabs 一样失败。

---

## 四、使用

- **单条朗读**：消息按钮栏的小喇叭，点一下从这条开头读到尾（旁白、动作、台词全读）。
- **暂停 / 继续**：正在读的时候，同一个小喇叭会变成暂停图标，点一下暂停（停在当前这句），再点一下接着读；右下角浮动条也有「暂停」。
- **停止**：右下角浮动条的「停止」（悬停变红），或设置面板里的「停止朗读」。停止会立刻掐掉当前音频，不会再把后面的分段读出来。
- **自动朗读**：勾「新回复自动朗读」。
- **连读**：勾「连读」，读完自动接下一条。

长回复按句切段（默认每段 200–1200 字），边播边预取下一段，段间几乎不断。播放倍速、音量是本地调节，不额外消耗字符额度。

### 更新日志

- **v1.8.0**：**移除 Breeze Blue**（用户反馈太贵）。删掉服务商切换、Breeze Key / 节点 / 模型、Breeze 的请求体与计费逻辑、`proxy-server.js` 的 `/breeze*` 路由、README 的接口速查表；升级时自动清掉旧设置里的 Breeze Key 与 `voc_` 音色（避免拿 Breeze 音色去打 ElevenLabs 报 422）。保留「请求通道」与「自检 Key」，两者对 ElevenLabs 同样有用。
- **v1.7.1**：新增「**自检 Key**」按钮，把 401 拆开看——打印当前 Key 的指纹（前缀、长度、是否带空格/引号/中文、是否 `sk_` 开头），并用 `xi-api-key` 与 `Authorization: Bearer` 两种头各探一次，外加账号信息接口；401 报错里直接带指纹和常见原因；转发时剔除酒馆 Basic 登录带来的 `Authorization: Basic …`（它会顶掉 Key，导致明明填对也 401）。
- **v1.7.0**：新增 **请求通道**（直连 / 经酒馆转发 `/proxy`）。请求整段编码后交给酒馆自带的 `/proxy/` 转发口（源码 `src/middleware/corsProxy.js`），由酒馆的 Node 服务端访问上游，浏览器这边不算跨域；转发时自动带 `X-CSRF-Token`，并把酒馆改写的 `400 Unauthorized` 还原成 401 提示。前提是酒馆 `enableCorsProxy: true`（新版本默认关闭）。
- **v1.6.0**：Breeze 地址改成「节点」下拉 + 跨域错误提示 + 代理新增 `/breeze-global` 路由。（v1.8.0 起 Breeze 相关全部移除）
- **v1.5.0**：新增 Breeze Blue 服务商。（v1.8.0 起移除）
- **v1.4.0**：修掉「按停止还在读 / 翻到下一条还在读上一条」的根因——停止时先硬停音频再取消任务（旧逻辑顺序颠倒，音频被提前从列表摘掉就掐不到了）；音频与停止钩子改为全页共享，重复安装两份扩展时任意一个停止按钮都能掐掉全部声音；换条（roll/Swipe）、开始生成、删除消息也会自动停；新增「诊断」按钮。
- **v1.3.0**：新增 `eleven_v4` / `eleven_v4_turbo` 模型选项（以及 v3、v4 的参数兼容处理），新增「自定义模型」输入框，可填任意 model_id。
- **v1.2.0**：重写播放控制。暂停真的会停住（含后续分段）、继续从原位置接着读；停止改为逐个掐断所有音频元素并清理，解决「按了停止还在读」的问题；浮动控制条加大、层级提到最上层，移动端更好点。
- **v1.1.0**：默认全文照读（旁白/动作/对白），新增连读。

---

## 五、跨域 / 网络异常

按顺序试这两条：

1. **切通道**：设置面板「请求通道」→ "经酒馆转发 /proxy"。前提是酒馆开了 `enableCorsProxy`（见前面「请求通道」一节）。
2. **自建代理**：在能出网的电脑/Termux 上跑附带的 `proxy-server.js`：

```bash
cd .../ElevenLabs-TTS
node proxy-server.js
```

设置里 **API 地址** 改成 `http://127.0.0.1:8787`（代理在电脑上、手机局域网访问则填电脑 IP）。

想快速判断通道通不通：点 **诊断** 按钮，走转发时会自动探测 `/proxy/` 并告诉你结果（"通道通着但上游回 401" 通常是 Key 不对，不是网络问题）。

## 六、常见报错

| 现象 | 处理 |
| --- | --- |
| 401 / `invalid_api_key` | 先点「**自检 Key**」：打印 Key 指纹（前缀+长度）和两种鉴权头的返回码，详见下一小节 |
| 402 / quota_exceeded | 免费字符用完了 |
| 422 voice_id | Voice ID 不对，重新选 |
| 没声音也没报错 | 安卓自动播放限制，先手点一次喇叭；检查媒体音量 |
| 和自带 TTS 抢播 | 关掉自带 TTS 的自动生成 |
| 点「停止」还有声音 | 点面板里的「诊断」：若显示「页面 audio 在播」但本扩展音频为 0，就是酒馆自带 TTS 在念，关掉它 |
| 提示「检测到重复安装」 | 你在两个目录各装了一份，删掉 `data/<你的用户名>/extensions/ElevenLabs-TTS` 或 `public/scripts/extensions/third-party/ElevenLabs-TTS` 其中一个，然后硬刷新 |
| 更新后行为没变 | 浏览器还在跑旧 JS：`Ctrl+Shift+R` 硬刷新，或重启酒馆 |
| `CORS proxy is disabled` | 酒馆的转发口没开：`config.yaml` 里 `enableCorsProxy: true`，或启动加 `--corsProxy` |
| 转发报 400 Unauthorized | 其实是上游的 401（酒馆为避免触发登录框，把 401 改写成 400）：Key 不对或音色没权限 |

### 401 到底卡在哪

点面板里的「**自检 Key**」，它会做三件事：

1. 打印当前 Key 的**指纹**：前 8 位、总长度，以及是否首尾带空格、含中文/引号、是否 `sk_` 开头；
2. 用 `xi-api-key` 和 `Authorization: Bearer` 两种头各问一次 `/v1/voices`，把状态码和 `code` 摊出来；
3. 再问一次 `/v1/user/subscription`，能返回 200 就说明 Key 有效，并顺带显示已用/总额度。

对号入座：

| 自检里看到 | 说明 |
| --- | --- |
| `API Key 是空的` | Key 没填，或没保存住 |
| `不是 sk_ 开头` / `含引号` / `首尾有空格` | 复制出了问题，重新从控制台复制纯文本 |
| `这是 Breeze 的 Key` | 本版本已移除 Breeze，去 elevenlabs.io 生成 `sk_` 开头的 Key |
| 两种头都 401，但指纹正常 | Key 被删/重置，或免费额度耗尽（个别账号表现成 401） |
| 两种头都 200 | Key 没问题，401 来自音色权限之类的环节 |
| 返回的是网页/HTML 或 `CORS proxy is disabled` | 问题在通道，不在 Key：见上一节 |

## 七、说明

SillyTavern 自带 TTS 也支持 ElevenLabs，但正文清洗规则不可控（动作、Markdown、括号标记都会念进去或念错）。这个扩展的价值在清洗规则、按条点读、连读、断句切块和本地代理。

## 八、ElevenLabs 接口速查

| 项目 | 值 |
| --- | --- |
| Base URL | `https://api.elevenlabs.io`（上游返回 `access-control-allow-origin: *`，所以能浏览器直连） |
| 合成 | `POST /v1/text-to-speech/{voice_id}?output_format=mp3_44100_128` |
| 鉴权 | 头 `xi-api-key: sk_...` |
| 请求体 | `{"text": "...", "model_id": "eleven_v4", "voice_settings": {"stability": 0.5, "similarity_boost": 0.75}}` |
| 可选字段 | `language_code`（两位码，如 `zh`）、`previous_text` / `next_text`（给上下文，改善跨句语气） |
| voice_settings | `stability` 0–1、`similarity_boost` 0–1、`style` 0–1、`use_speaker_boost`（v4/v3 只认前两个） |
| 音色列表 | `GET /v1/voices` |
| 额度 | `GET /v1/user/subscription` → `character_count` / `character_limit` / `next_character_count_reset_unix` |
| 计费参考 | 按 100 万字符计：v4 / v3 / v2 约 $80、Flash / v4 Turbo 约 $40 |

> 之前接过的 Breeze Blue（`api.breezeblue.cn`）已在本版本移除。想省钱可以改用 `eleven_flash_v2_5` / `eleven_v4_turbo`（单价减半）；国内网络到不了 ElevenLabs 时，用「经酒馆转发」或自跑 `proxy-server.js`。
