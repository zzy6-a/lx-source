# 小马music 音源

[![版本](https://img.shields.io/github/v/tag/zzy6-a/lx-source?style=flat-square&label=version&color=2e7d32)](https://github.com/zzy6-a/lx-source/tags)
[![Stars](https://img.shields.io/github/stars/zzy6-a/lx-source?style=flat-square&color=2e7d32)](https://github.com/zzy6-a/lx-source/stargazers)
[![最近更新](https://img.shields.io/github/last-commit/zzy6-a/lx-source?style=flat-square&label=updated&color=2e7d32)](https://github.com/zzy6-a/lx-source/commits/main)

LX Music / Sollin 的自定义音源脚本，支持 **QQ音乐 / 网易云 / 酷我 / 酷狗 / 咪咕** 五平台，四档音质（含 24bit 母带）。

和同类脚本的区别：

- **多线路并发竞速**，不串行空等死链路，谁先给可用地址就用谁
- **只返回完整曲目**：校验真实文件大小与容器魔数，30 秒试听片段会被拦下换线路
- **拿不到的档位自动降级**，不给播放不了的地址，检测页能看到实际大小
- **全文可读**：无混淆、无远端配置、无自毁逻辑，更新走本仓库的 `version.json`

## 导入

**方式一：URL 导入（推荐，能自动更新）**

在音源设置里选「URL 导入」，粘贴：

```
https://cdn.jsdelivr.net/gh/zzy6-a/lx-source@main/xiaoma-music.js
```

**方式二：本地文件导入**

下载 `xiaoma-music.js`，用「选择文件」导入。本地导入的副本无法自动更新。

## 音质

脚本实际声明的档位（2026-12-30 实测）：

| 平台 | 标准 128k | 高品质 320k | 无损 FLAC | 24bit 无损 |
|---|---|---|---|---|
| QQ音乐 | ✅ | ✅ | ✅ 44.1kHz/16bit | —（依赖落月 q14/q11/q10，号池不稳定，1.0.10 起不声明） |
| 网易云 | ✅ | ✅ | ✅（曲目有 24bit 无损时即 24bit/44.1kHz） | ✅ hires（48kHz/24bit） |
| 酷我 | ✅ | ✅ | ✅ 44.1kHz/16bit（br=2000kflac 才是真 fLaC） | — |
| 酷狗 | ✅ | ✅ | ✅ 44.1kHz/16bit（曲目有 SQ 文件时） | — |
| 咪咕 | ✅ 3.30MB（咪咕单码率） | ✅ 8.25MB（咪咕 CDN 路径改写 MP3_320，失败再换源酷我） | ✅ 咪咕 CDN 路径改写 `歌曲下载/flac`（48kHz/16bit，22.53MB） | ✅ 咪咕 CDN 路径改写 `歌曲下载/flac_24bit`（48kHz/24bit，42.33MB；曲目没有时如实失败降级） |

脚本返回前会拉前 16KB 校验真实容器：`无损` 档必须解析出未加密的 fLaC 且
STREAMINFO 合法，`24bit 无损` 档还要求位深 ≥ 24，不满足就不给地址、由软件按档位
逐级降级。所以界面上的「无损」是真实未加密 FLAC，不是拿 320k MP3 冒充。
平台本身没有更高档位时（如网易某首歌 lossless 与 hires 都是 24bit/44.1kHz 同一份文件），
24bit 档会回退到与无损同一文件 —— 看检测页的实际大小即可判断。

## 自动更新

脚本启动 3 秒后会检查本仓库的 `version.json`。发现新版本时，软件弹出提示，
点「一键更新并替换」即可完成升级，不需要手动重新导入。

LX 协议限制：脚本无权替换自己，必须由你点那一下。

## 延迟（1.0.11 优化后实测）

- 酷我搜索改用 fish 同款 `client=kt` 参数（实测 56-62ms，旧的 `mobi=1&vipver=1` 要 189-455ms）
- 搜索反查结果（歌名+歌手 → ID/hash）缓存 10 分钟：检测页同一首歌测多档只搜一次
- 咪咕 CDN 改写不再对 base URL 先做多余的 8KB 探测（改写后的地址本来就会按真实规格校验）
- 所有多线路都是并发竞速，死线路失败即让位，不串行阻塞；播放链接缓存 3 分钟

2026-12-30 实测（含搜索反查）：QQ 128k 316ms / 320k 243ms / 无损 755ms；
网易 128k 450ms / 320k 406ms / 无损 451ms / 24bit 429ms；酷我 128k 489ms / 320k 352ms / 无损 393ms；
酷狗 ~950ms；咪咕 128k 1490ms / 320k 1205ms / 无损 1428ms / 24bit 1445ms。

## 手机端（1.0.12 修复）

LX Music 手机版的脚本沙箱是 QuickJS，`lx.request` 只有显式传 `binary: true` 才会把响应体按二进制交给脚本
（否则会 UTF-8 解码成字符串）；并且它的响应对象没有桌面版的 `resp.raw`，`binary:true` 的 `Buffer`
经 JSON 桥后会变成 `{ type: 'Buffer', data: [...] }`。

1.0.11 及以前所有校验请求都没传 `binary:true`，手机端读到的是被破坏的字节 → FLAC 位深/魔数校验全失败，
只有不做校验的网易 128k/320k 能播。1.0.12 起：

- `http(..., { raw: true })` 与 `isPlayableAudio` 都带 `binary: true`；
- 兼容 `{type:'Buffer',data:[...]}` / `Uint8Array` / `ArrayBuffer` / 普通数组等二进制形态；
- 宿主完全不给原始字节时，`isPlayableAudio` 只要不是 HTML 错误页就放行，FLAC 只认 `fLaC` 魔数并按线路信任
  （网易 `hires` / 咪咕 `flac_24bit` 路由本身就是 24bit 档）。

## 常见问题

**导入后检测页全红 / 播放失败？**
先确认用的是上面的 URL 导入（本地导入的旧副本不会自动更新），再看软件里的脚本版本是不是最新版。还不行就开 [Issue](https://github.com/zzy6-a/lx-source/issues/new/choose)，写清平台、歌名歌手、软件版本和报错截图，方便定位是哪条线路挂了。

**显示「无损」但听起来不像 / 文件很小？**
见上面「音质」一节：无损档返回前会按 fLaC STREAMINFO 校验，是真未加密 FLAC；
24bit 档还要求位深 ≥ 24。平台没有更高档位时会回退到与无损同一文件，看检测页的实际文件大小判断。

**某个平台突然全挂了？**
多半是上游接口或号池被风控，不一定是脚本坏了。开 Issue 报一下平台和时间，我确认后会发新版，URL 导入的用户会收到一键更新提示。

## Sollin 手机版兼容（1.0.13）

Sollin 手机版是 Flutter + WebView 跑 LX 脚本（`package:flutter_sollin/src/source/lx_script_executor.dart`），
它的 `lx.request` 与官方 LX 不同：

- 对音频 CDN URL 的请求（Range 探测/字节检查）会直接返回 `{ mediaResponse: true, url }`，**没有 body / 没有字节**；
- 新版检测固定测 5 档：`128k / 320k / flac / flac24bit / hires`（Hi-Res）。

1.0.13 的处理：

- `hires` 映射为平台最高档（QQ/网易/咪咕 → flac24bit，酷我/酷狗 → flac）；
- 拿不到正文（空 head / `mediaResponse`）时不再判「返回的地址无内容」，按线路信任放行（桌面端仍按真实字节做 FLAC 位深校验）；
- `getFlacSpec` / `isPlayableAudio` / `tryLine` 都识别 `mediaResponse`；头部探测请求本身抛错（如 HTTP 500）也按线路信任放行，不再误杀
- 1.0.14 补上探测失败容忍（`tryLine` catch / `getFlacSpec` catch / `isPlayableAudio` err 均按信任处理）

这样手机检测 5 平台 × 5 档（25 项）不再被校验误杀。

好用的话点个 ⭐ Star，是我继续维护下去的动力。

## 反馈

- 播放问题 / 线路失效：[开 Issue](https://github.com/zzy6-a/lx-source/issues/new/choose)
- 更新记录：[Tags](https://github.com/zzy6-a/lx-source/tags) · [Commits](https://github.com/zzy6-a/lx-source/commits/main)

## 发布新版本的流程（维护者）

1. 改 `xiaoma-music.js` 里的 `@version` 和 `CURRENT_VERSION`
2. 提交推送，并打 tag（如 `git tag v1.0.1 && git push origin v1.0.1`）
3. 改 `version.json`：`version`、`notes`，并把 `url` 指向**该 tag 或脚本提交的 commit**的 CDN 地址
   （`@v1.0.1` / `@<commit-sha>`，不要用 `@main`，避免 jsDelivr 分支缓存返回旧脚本）

用户端下次启动就会收到更新提示。

## 已知限制

- 酷我 `nmobi` 的 `br=flac` 给的是加密 mgg，`br=2000kflac` 才是真 fLaC（F000…flac）；
  脚本已改用 2000kflac，所以酷我无损可用，但多数曲目仍是 44.1kHz/16bit（真无损档），不声明 24bit
- QQ 的 24bit 只有落月（vkeys）的 q14（母带）/q11（Hi-Res）/q10（SQ 44.1k/24bit）能给，
  号池经常 `code=2 系统运行异常：Redis异常` 或超时，检测页固定红一项；**1.0.10 起
  QQ 只声明 128k / 320k / flac**，24bit 代码路径保留但不再对外声明。
  128k/320k/无损走 fish 同源（`music.xn--q35am7h.site`）与 xunhuisi，实测稳定
- QQ 的「无损」优先走 fish 同源（44.1kHz/16bit 真 FLAC，24.65MB/首），
  vkeys 的 q10/q11/q14/q13/q16 只作为补充候选；拿不到 FLAC 时会抛错让软件降级到高品
- 网易云 2026-12-29 起主线路改为 `dm.jfjt.cc`（必须带 Referer），备线 `yy.zddyr.top`；
  旧的海堂 `wy_song_kw.php` 已 404、gdstudio 已 521，均不再使用
- 酷狗无损依赖曲目本身有 SQ 文件：搜索已带 `platform=WebFilter` 等参数，能拿到
  SQFileHash/HQFileHash；没有 SQ 文件的曲目会如实抛错并降级
- 酷狗/酷我/咪咕的解析走第三方转发站（`yy.zddyr.top` 星海主后端、`yy.kxwa.top` 备线），
  上游限流时会返回 `code=429`，脚本已做多线并发兜底
- 咪咕官方 `listen-url` 只给 128k 单码率链接，但咪咕 CDN 的 URL 路径可以改写：
  `/标清高清/MP3_128_16_Stero/<id>.mp3` → `/歌曲下载/flac_24bit/<id>.flac`，
  同一文件 id 直接出 48kHz/24bit 真 FLAC（星澜 StellarWave 的做法，实测可用）。
  改写要**去掉原 query** 并把中文路径 `encodeURI`，带着原 query 改路径会 404；
  改写失败再用 fish 的「换源到酷我」兜底：歌名+歌手 → 酷我搜索 → 2000kflac
- 1.1.1：Sollin 手机版传的咪咕 songmid 是 copyrightId（`6005662LKXJ` / `60054701964` 这种，含字母或 11 位），
  `mg` 只认 7~10 位纯数字的咪咕歌曲 id，其他一律按歌名+歌手重搜咪咕搜索接口
- 1.1.1：酷狗 320k/FLAC 增加了 cyapi（`cyapi.top/API/kugou_music.php`）与星海备用 `zrcdy.dpdns.org` 两条线，
  全失败时按歌名+歌手换源酷我（Sollin 手机版上 zddyr/kxwa 偶发「无地址」时仍能出地址）
- `flac24bit` 档只在脚本声明了它的平台（QQ / 网易云）被请求时才会走；酷我/酷狗的
  24bit 请求不会被检测页测到，因为它们只声明到 flac

## 说明

脚本全文可读，无混淆、无远端配置、无自毁逻辑。所有音源接口均来自各平台的公开
Web/移动端接口或社区转发站，仅供个人学习与测试使用。
