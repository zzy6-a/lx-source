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

每个平台支持四档：

| 档位 | 说明 |
|---|---|
| 标准 | 128k |
| 高品质 | 320k |
| 无损 | FLAC 无损（各平台能给到的最高无损档，QQ 为 44.1kHz/24bit） |
| 24bit 无损 | 更高的无损档（QQ 为 192kHz/24bit 母带 ≈180MB/首；网易有时能拿到 24bit/88.2kHz） |

**这两个标签是「请求档位」，不是对文件位深的验证结果。** LX 协议只让脚本返回 URL，
软件无法知道真实文件格式；平台没有该档位时脚本会降级，但界面仍显示请求的档位。
因此会出现「无损 和 24bit 大小一样」甚至「24bit 比无损小」—— 1.0.2 起已修复
酷我/酷狗把 24bit 请求掉到 128k、网易竞速被 320k MP3 抢先等 bug，但**平台本身没有
更高档位时，24bit 仍然会回退到与无损同一份文件**。看实际大小可判断真假：
QQ 的 24bit 档一首歌动辄 100MB+，网易 24bit/88.2kHz 约 110MB，几十 MB 的「24bit」多半不是。

拿不到对应档位时会自动降级并在检测页显示实际大小，不会给播放不了的地址。

## 自动更新

脚本启动 3 秒后会检查本仓库的 `version.json`。发现新版本时，软件弹出提示，
点「一键更新并替换」即可完成升级，不需要手动重新导入。

LX 协议限制：脚本无权替换自己，必须由你点那一下。

## 常见问题

**导入后检测页全红 / 播放失败？**
先确认用的是上面的 URL 导入（本地导入的旧副本不会自动更新），再看软件里的脚本版本是不是最新版。还不行就开 [Issue](https://github.com/zzy6-a/lx-source/issues/new/choose)，写清平台、歌名歌手、软件版本和报错截图，方便定位是哪条线路挂了。

**显示「无损」但听起来不像 / 文件很小？**
见下面「音质」一节：标签是请求档位，不是实测结果。看检测页的实际文件大小判断，几十 MB 的「24bit」多半是降级了。

**某个平台突然全挂了？**
多半是上游接口或号池被风控，不一定是脚本坏了。开 Issue 报一下平台和时间，我确认后会发新版，URL 导入的用户会收到一键更新提示。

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

- 酷我的 flac 是加密流，会自动降级到 320k
- QQ 的「无损」依赖落月（vkeys）的号池：部分曲目返回 `code=110001 cookie异常：账号被风控无法获取`，q10/q14 都拿不到，只能降级 320k。
  - 1.0.1 起 q10 失败会再试 q14（192kHz/24bit 母带），仍是真 FLAC
  - LX 协议只允许脚本返回 URL，**软件无从知道真实码率**，所以即使回退 320k，界面仍显示请求的音质（「无损」）。看到「无损」不等于真的是 FLAC。
  - 实测（2026-12-15，QQ 平台 13 首）：5 首能拿到真无损，其余 8 首回退 320k；同一个 API 号池对不同曲目的风控结果不同。
- 咪咕只有单一码率，四档返回同一文件
- 酷狗依赖第三方转发站，返回的可能实际是酷我源

## 说明

脚本全文可读，无混淆、无远端配置、无自毁逻辑。所有音源接口均来自各平台的公开
Web/移动端接口或社区转发站，仅供个人学习与测试使用。
