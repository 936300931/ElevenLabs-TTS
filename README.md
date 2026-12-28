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

先在最上面的 **服务商** 下拉里选一家：

| 服务商 | Key 形如 | 地址 | 说明 |
| --- | --- | --- | --- |
| ElevenLabs（官方） | `sk_...` | `https://api.elevenlabs.io` | 情感最好，走国际网络 |
| Breeze Blue | `brz_...` | `https://api.breezeblue.cn` | 便宜、国内直连，路径与 ElevenLabs 完全一致 |

### 选 Breeze Blue 时

1. 打开 breezeblue.cn（或国际站 breezeblue.ai）→ 工作台 → **API 密钥** → 新建，复制 `brz_...` 填进「Breeze Key」。
2. 点 **获取音色列表**（会自动只取 `language_code=zh` 的中文音色）→ 选一个。
3. **Breeze 模型** 建议留 `breeze-tts-2-multilingual`。

**Breeze 节点**怎么选：

| 节点 | 地址 | 跨域 | 说明 |
| --- | --- | --- | --- |
| 国内节点 | `https://api.breezeblue.cn` | 已开放 | **推荐**，浏览器直连，不用代理 |
| 国际节点 | `https://api.breeze.blue` | 未开放 | 国际站账号用，必须走代理 |
| 国际备用 | `https://api.breezeblue.ai` | 未开放 | 同上 |
| 自定义 / 代理地址 | 自己填 | 看情况 | 例如 `http://127.0.0.1:8787/breeze-global` |

国际站的 Studio 页面（`breezeblue.ai/zh/app/text-to-speech`）只是网页版编辑器，它背后调的也是同一个 `/v1/text-to-speech/{voice_id}`，没有单独的“网页专用接口”。所以要用国际站，把节点换成国际节点再配代理即可。

### 选 ElevenLabs 时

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

Breeze 的 `voice_settings` 是另一套字段（`guidance_scale` / `use_speaker_boost` / `speed` / `volume`），扩展只发 `use_speaker_boost`，其余保持服务端默认；**单请求上限 1000 字符**，所以 Breeze 模式下切段上限会自动收到 900，设置里填再大也会被压回 900。

---

## 四、使用

- **单条朗读**：消息按钮栏的小喇叭，点一下从这条开头读到尾（旁白、动作、台词全读）。
- **暂停 / 继续**：正在读的时候，同一个小喇叭会变成暂停图标，点一下暂停（停在当前这句），再点一下接着读；右下角浮动条也有「暂停」。
- **停止**：右下角浮动条的「停止」（悬停变红），或设置面板里的「停止朗读」。停止会立刻掐掉当前音频，不会再把后面的分段读出来。
- **自动朗读**：勾「新回复自动朗读」。
- **连读**：勾「连读」，读完自动接下一条。

长回复按句切段（默认每段 200–1200 字），边播边预取下一段，段间几乎不断。播放倍速、音量是本地调节，不额外消耗字符额度。

### 更新日志

- **v1.6.0**：Breeze 地址改成「节点」下拉（国内 `api.breezeblue.cn` / 国际 `api.breeze.blue` / 备用 `api.breezeblue.ai` / 自定义代理），选到没开放跨域的节点会当场提示；连不上时把 `Failed to fetch` 翻译成具体处理办法；`proxy-server.js` 新增 `/breeze-global/*` 路由转发国际站。
- **v1.5.0**：新增 **Breeze Blue（breezeblue.cn）** 服务商。接口路径与 ElevenLabs 一致（`POST /v1/text-to-speech/{voice_id}`，`xi-api-key` 鉴权），但请求体换成 Breeze 的 `voice_settings`（只发 `use_speaker_boost`）、不发 `language_code` 以避免服务端二次切段；单段字符上限自动收到 900；音色列表按中文过滤；额度查询读 `GET /v1/api-keys/current` 的 `credit_remaining`。两家 Key 与音色分开保存，切换服务商不会互相覆盖。
- **v1.4.0**：修掉「按停止还在读 / 翻到下一条还在读上一条」的根因——停止时先硬停音频再取消任务（旧逻辑顺序颠倒，音频被提前从列表摘掉就掐不到了）；音频与停止钩子改为全页共享，重复安装两份扩展时任意一个停止按钮都能掐掉全部声音；换条（roll/Swipe）、开始生成、删除消息也会自动停；新增「诊断」按钮。
- **v1.3.0**：新增 `eleven_v4` / `eleven_v4_turbo` 模型选项（以及 v3、v4 的参数兼容处理），新增「自定义模型」输入框，可填任意 model_id。
- **v1.2.0**：重写播放控制。暂停真的会停住（含后续分段）、继续从原位置接着读；停止改为逐个掐断所有音频元素并清理，解决「按了停止还在读」的问题；浮动控制条加大、层级提到最上层，移动端更好点。
- **v1.1.0**：默认全文照读（旁白/动作/对白），新增连读。

---

## 五、跨域 / 网络异常

浏览器直连 `api.elevenlabs.io` 大多数情况可用（上游返回 `access-control-allow-origin: *`）。若报 CORS、`Failed to fetch`：

```bash
cd .../ElevenLabs-TTS
node proxy-server.js
```

设置里 **API 地址** 改成 `http://127.0.0.1:8787`（代理在电脑上、手机局域网访问则填电脑 IP）。

## 六、常见报错

| 现象 | 处理 |
| --- | --- |
| 401 / invalid_api_key | Key 错或带空格 |
| 402 / quota_exceeded | 免费字符用完了 |
| 422 voice_id | Voice ID 不对，重新选 |
| 没声音也没报错 | 安卓自动播放限制，先手点一次喇叭；检查媒体音量 |
| 和自带 TTS 抢播 | 关掉自带 TTS 的自动生成 |
| 点「停止」还有声音 | 点面板里的「诊断」：若显示「页面 audio 在播」但本扩展音频为 0，就是酒馆自带 TTS 在念，关掉它 |
| 提示「检测到重复安装」 | 你在两个目录各装了一份，删掉 `data/<你的用户名>/extensions/ElevenLabs-TTS` 或 `public/scripts/extensions/third-party/ElevenLabs-TTS` 其中一个，然后硬刷新 |
| 更新后行为没变 | 浏览器还在跑旧 JS：`Ctrl+Shift+R` 硬刷新，或重启酒馆 |

## 七、说明

SillyTavern 自带 TTS 也支持 ElevenLabs，但正文清洗规则不可控（动作、Markdown、括号标记都会念进去或念错）。这个扩展的价值在清洗规则、按条点读、连读、断句切块和本地代理。

## 八、Breeze Blue 接口速查

官方文档：<https://docs.breezeblue.ai>，控制台：<https://breezeblue.cn/app/api-keys>

| 项目 | 值 |
| --- | --- |
| Base URL | `https://api.breezeblue.cn`（国内节点，已开放跨域）；国际站 `https://api.breeze.blue` / `https://api.breezeblue.ai`（没开跨域） |
| 合成 | `POST /v1/text-to-speech/{voice_id}?output_format=mp3_24000_128` |
| 鉴权 | 头 `xi-api-key: brz_...`（也接受 `Authorization: Bearer`） |
| 请求体 | `{"text": "...", "model_id": "breeze-tts-2-multilingual", "voice_settings": {"use_speaker_boost": true}}` |
| 可选字段 | `language_code`（两位码，如 `zh`）、`instructions`（用同语言写表演指导）、`text_normalization` |
| voice_settings | `guidance_scale` 1–10（默认 1）、`use_speaker_boost`、`speed` 0.5–2、`volume` 0.01–2 |
| 模型 | `breeze-tts-2` / `breeze-tts-2-multilingual` / `breeze-tts-2.6`（后者支持发音词典） |
| 音色列表 | `GET /v1/voices?page_size=100&language_code=zh` |
| 额度 | `GET /v1/api-keys/current` → `api_key.credit_remaining` |
| 文本上限 | 同步/流式/异步单请求 1000 字符（申请可到 2000），超长直接报错不截断 |
| 计费 | 汉字/假名/谚文每字 2 计费单位，其它 1 单位；10 单位 = 1 credit。即 **1 个汉字 = 0.2 credit** |
| 充值 | 10,000 credits = $3（最低 $5 起，$5 → 16,667 credits） |

算下来中文约 **¥4.3 / 万汉字**（1 credit≈$0.0003，1 汉字=0.2 credit），比 ElevenLabs v4 便宜约 25%，比 Flash 略贵，但胜在国内直连、无需梯子。

**注意**：`language_code: "zh"` 且非流式请求时，超过 500 字符的文本会被服务端再切成最多 5 段、段间插 0.25 秒静音（只计费一次）。本扩展主动不发 `language_code`，就是为了避免这层额外切分。

### 关于国际站

`https://breezeblue.ai/zh/app/text-to-speech` 是国际站的网页版 TTS 编辑器（Studio），要登录才能用，它不是独立接口——它调的还是 `POST /v1/text-to-speech/{voice_id}`，音色、模型、计费与 API 完全一致。

区别只有两点：

1. 域名不同：国际站走 `api.breeze.blue`（或 `api.breezeblue.ai`），国内站走 `api.breezeblue.cn`；
2. 跨域不同：只有国内节点回 `Access-Control-Allow-Origin`，国际站两个域名预检直接 405，浏览器发不出请求，所以国际站必须经 `proxy-server.js`：

```
node proxy-server.js
# 扩展里：服务商 Breeze Blue → 节点「自定义 / 代理地址」→ 填 http://127.0.0.1:8787/breeze-global
```

两个站的 credits 是否互通取决于你的账号归属，换站后建议先点一次「查询额度」确认。
