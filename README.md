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

### 方式 A：用链接安装（和别人的扩展一样，需要先建一次仓库）

SillyTavern 的「安装扩展」按钮只认 **Git 仓库地址**（服务端执行 `git clone`），所以直接给一个 zip 链接是不行的，必须先把文件放进一个公开仓库。

三步，手机浏览器也能做：

1. 打开 github.com → 右上 `+` → **New repository** → 名字填 `ElevenLabs-TTS` → 选 **Public** → Create。
2. 进仓库 → **Add file → Upload files** → 把 `manifest.json`、`index.js`、`style.css` 三个文件一起上传 → Commit。
3. 复制仓库地址，形如 `https://github.com/你的用户名/ElevenLabs-TTS`，到酒馆里：扩展（积木图标）→ **Install Extension** → 粘贴 → Install just for me。

> 仓库必须是 **Public**，私有仓库 clone 会失败。装好后重启酒馆、刷新页面。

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

1. **API Key**：elevenlabs.io 登录 → 头像 → API Keys → 创建，形如 `sk_...`。
2. 点 **获取音色列表** → 选一个音色（多语言模型下中文都能读）。
3. **模型**：中文优先 `eleven_multilingual_v2`；省额度/要更快用 `eleven_turbo_v2_5`、`eleven_flash_v2_5`。

小说口播参数建议：稳定度 0.4–0.55、相似度 0.75、风格 0–0.3、Speaker Boost 开、单段字符上限 1200。

---

## 四、使用

- **单条朗读**：消息按钮栏的小喇叭，点一下从头读到尾，再点停止。
- **自动朗读**：勾「新回复自动朗读」。
- **连读**：勾「连读」，读完自动接下一条。
- **停止**：右下角悬浮按钮。

长回复按句切段，边播边预取下一段，段间几乎不断。播放倍速、音量是本地调节，不额外消耗字符额度。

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

## 七、说明

SillyTavern 自带 TTS 也支持 ElevenLabs，但正文清洗规则不可控（动作、Markdown、括号标记都会念进去或念错）。这个扩展的价值在清洗规则、按条点读、连读、断句切块和本地代理。
