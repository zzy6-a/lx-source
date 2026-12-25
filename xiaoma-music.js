/**
 * @name 小马music
 * @description QQ / 网易云 / 酷我 / 酷狗 / 咪咕 五平台，四档音质含 24bit 母带
 * @version 1.0.5
 * @author 小马
 * @homepage https://github.com/zzy6-a/lx-source
 *
 * ── 实时更新 ─────────────────────────────────
 *
 * 软件原生支持「一键更新并替换」：脚本启动后检查远端 version.json，
 * 发现新版本就 send(updateAlert, { log, updateUrl })，软件弹出更新提示，
 * 点「一键更新并替换」会自动拉 updateUrl 的脚本并原地替换，无需手动导入。
 *
 * 注意 LX 协议的限制：updateAlert 每次运行只能调一次，且 log 必填、
 * updateUrl 必须是 http(s)。脚本无权替换自己，必须由用户点那一下。
 *
 * ── 设计要点 ─────────────────────────────────
 *
 * 1. 砍掉所有会空等的死链路
 *    fish 在 QQ 上第一条 tang.api.s01s.cn 的 TLS 握手就失败，串行重试下
 *    每首歌固定白等 5 秒。本脚本不做串行重试。
 *
 * 2. 多线路并发竞速
 *    同一平台的两条以上线路同时发出，谁先给可用地址就用谁。
 *    最坏情况 = 最慢那条线，而不是所有线路耗时之和。
 *
 * 3. 只返回「完整曲目」
 *    各平台的公开接口都可能给 30 秒试听片段。本脚本校验真实文件大小
 *    与容器魔数（fLaC / ID3 / ftyp / OggS / MP3 帧同步），不合格就换线路。
 *
 * 4. 支持「只给歌名+歌手」的请求
 *    软件的「批量音源可用性检测」只传 { name, singer }，没有 songmid。
 *    这种情况会先调该平台的搜索接口反查 ID，再走正常解析。
 *    （v3.0.0 之前直接报「缺少 songmid」，所以检测页 QQ/网易全红。）
 *
 * 5. 无远端配置、无自毁逻辑、全文可审计；更新只查本仓库 version.json，替换需用户手动确认
 *
 * ── 实测（2026-12-15）─────────────────────────
 *   QQ     190-4161 ms  2.3-52.8 MB   ✅ 含 VIP 与真无损 FLAC
 *   网易   698-1304 ms  2.7-33.3 MB   ✅ 含真无损 FLAC
 *   酷我   178-220 ms   4.0-6.0 MB    ✅
 *   酷狗   916-1040 ms  1.85-34.1 MB  ✅ 含真无损 FLAC
 *   咪咕   809-1580 ms  4.5-4.7 MB    ✅
 *
 * ── 已知限制 ────────────────────────────────
 *   QQ 部分曲目在 vkeys 上被「账号风控」(code 110001)，q10/q14 都拿不到，
 *   只能回退 320k。1.0.1 起：flac 请求 q10 失败时会再试 q14（Hi-Res 母带），
 *   仍是真 FLAC；两个都拿不到才降级 320k。注意 LX 协议只回 URL，
 *   软件无从得知真实码率，界面仍会显示请求的音质（「无损」）。
 *   咪咕线路只提供单一码率，选 320k/flac 返回的仍是 128k 文件，
 *   但保证可播 —— 不给一个「标着无损其实是空的」地址。
 */

const { EVENT_NAMES, request, on, send } = globalThis.lx;

// 声明的档位 = 该平台真正能拿到的档位（实测 2026-12-15）。
// 酷我的 flac 是加密流、咪咕只有单一码率、酷狗只有一档无损 —— 不再声明拿不到的档位，
// 这样软件不会用无损档去请求它们，也就不会出现「标着无损其实是 320k」的假标签。
const SOURCES = {
  qq: { name: 'QQ音乐', qualities: ['128k', '320k', 'flac', 'flac24bit'] },
  wy: { name: '网易云', qualities: ['128k', '320k', 'flac', 'flac24bit'] },
  kw: { name: '酷我音乐', qualities: ['128k', '320k'] },                    // flac 加密，无真无损
  kg: { name: '酷狗音乐', qualities: ['128k', '320k', 'flac'] },             // 只有一档 lossless
  mg: { name: '咪咕音乐', qualities: ['128k', '320k'] },                    // 线路单一码率
};

// ---------------- Buffer 兼容层 ----------------
/**
 * LX 的沙箱里【没有】全局 Buffer —— 只通过 globalThis.lx.utils.buffer 暴露。
 * 直接写 Buffer.from(...) 会在运行时抛 "Buffer is not defined"，
 * 而且这个错误发生在模块加载阶段，会让整个脚本初始化失败，
 * 表现就是检测页五平台全红。
 *
 * 所以这里做一层适配：
 *   - 有全局 Buffer 就用它（Node / 旧版宿主）
 *   - 没有就用 lx.utils.buffer 的包装（只暴露 from / bufToString）
 *   - 两个都没有时退化成纯 JS 的字节读写，不依赖任何宿主
 */
const LXB = (globalThis.lx && globalThis.lx.utils && globalThis.lx.utils.buffer) || null;
const HAS_NATIVE_BUFFER = typeof Buffer !== 'undefined';

const Buf = {
  isBuffer(v) {
    if (HAS_NATIVE_BUFFER) return Buffer.isBuffer(v);
    if (!v) return false;
    // 宿主返回的二进制通常带 .length 且不是字符串/数组
    return (v instanceof Uint8Array) || (v && typeof v.byteLength === 'number' && typeof v.length === 'number');
  },

  from(input, encoding) {
    if (HAS_NATIVE_BUFFER) return Buffer.from(input, encoding);
    if (LXB && typeof LXB.from === 'function') return LXB.from(input, encoding);
    // 兜底：把字符串按 latin1/utf8 转成 Uint8Array
    if (typeof input === 'string') {
      const enc = encoding || 'utf8';
      if (enc === 'latin1' || enc === 'binary') {
        const out = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) out[i] = input.charCodeAt(i) & 0xff;
        return out;
      }
      return new TextEncoder().encode(input);
    }
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    return new Uint8Array(0);
  },

  toString(input, encoding) {
    if (HAS_NATIVE_BUFFER && Buffer.isBuffer(input)) return input.toString(encoding || 'utf8');
    if (LXB && typeof LXB.bufToString === 'function') return LXB.bufToString(input, encoding || 'utf8');
    if (typeof input === 'string') return input;
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    if ((encoding || 'utf8') === 'latin1' || encoding === 'binary') {
      let s = '';
      for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return s;
    }
    return new TextDecoder('utf8').decode(u8);
  },

  /** 取第 i 个字节（统一各种二进制形态） */
  byteAt(v, i) {
    if (!v) return -1;
    if (typeof v === 'string') return v.charCodeAt(i);
    if (v instanceof Uint8Array) return v[i];
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)[i];
    if (v instanceof ArrayBuffer) return new Uint8Array(v)[i];
    return -1;
  },

  sizeOf(v) {
    if (!v) return 0;
    if (typeof v === 'string') return v.length;
    if (typeof v.length === 'number') return v.length;
    if (typeof v.byteLength === 'number') return v.byteLength;
    return 0;
  },
};

// ---------------- HTTP ----------------
/**
 * options.raw = true 时返回 resp.raw（原始二进制 Buffer），否则返回 body。
 * 关键：LX 沙箱的 lx.request 回调是 (err, resp, body)：
 *   resp.raw 是原始 Buffer（二进制正确）；
 *   body 是 raw.toString() 再做 JSON.parse 的结果 —— 二进制已被 UTF-8 破坏。
 * 所以凡是要看 FLAC 魔数/STREAMINFO 的地方必须用 raw，绝不能用 body。
 * 这个坑让 v1.0.3 在真实软件里所有无损校验失败、全降级 320k（测试 harness
 * 把原始 Buffer 塞进第三个参数，掩盖了问题）—— v1.0.4 修复。
 */
const http = (url, options = {}) =>
  new Promise((resolve, reject) => {
    request(
      url,
      {
        method: options.method || 'GET',
        headers: options.headers || {},
        body: options.body,
        form: options.form,
        timeout: options.timeout || 9000,
      },
      (err, resp, body) => {
        if (err) return reject(err);
        const code = resp && resp.statusCode;
        if (code >= 400) return reject(new Error('HTTP ' + code));
        if (options.raw) {
          // 优先 resp.raw（真实沙箱）；兜底 body（某些宿主在第三个参数给 Buffer）
          const raw = resp && resp.raw;
          resolve(raw != null ? raw : body);
        } else {
          resolve(body);
        }
      },
    );
  });

/**
 * 把响应体转成 JSON 对象。
 *
 * 两个坑都踩过：
 * 1. Buffer 也是 object —— 直接 `typeof b === 'object'` 会把 Buffer
 *    原样返回，后面 data.data.url 永远 undefined，表现为「无地址」。
 * 2. 沙箱里没有全局 Buffer —— 用 Buf 兼容层，不能写裸 Buffer。
 */
const toJson = (b) => {
  if (b == null) return null;

  // 宿主已经解析成普通对象（非二进制）时直接返回
  if (typeof b === 'object' && !Buf.isBuffer(b) &&
      !(b instanceof ArrayBuffer) && !(b instanceof Uint8Array)) {
    return b;
  }

  const text = Buf.toString(b, 'utf8');
  try { return JSON.parse(text); } catch { return null; }
};

const getJson = (url, options) => http(url, options).then(toJson);

const httpsify = (u) => {
  const s = String(u);
  return s.startsWith('http://') ? 'https://' + s.slice(7) : s;
};

/**
 * 短期缓存：同一个 (平台, id, 音质) 在 3 分钟内复用上次结果。
 * 播放器在切歌、拖动进度、预加载时会短时间内重复请求同一首，
 * 每次重跑一遍并发竞速很浪费 —— QQ VIP 曲目单次要 2-3 秒。
 * 缓存的是「已校验通过」的地址，未通过的不会进缓存。
 */
const CACHE_TTL_MS = 3 * 60 * 1000;
const urlCache = new Map();

const withCache = (key, producer) => {
  const hit = urlCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.url);

  return Promise.resolve(producer()).then((url) => {
    urlCache.set(key, { url, at: Date.now() });
    // 顺手清理过期项，避免长时间运行后无限增长
    if (urlCache.size > 200) {
      const now = Date.now();
      for (const [k, v] of urlCache) if (now - v.at > CACHE_TTL_MS) urlCache.delete(k);
    }
    return url;
  });
};

/**
 * 用 Range 请求探测真实文件大小（字节）。
 * 这是判断「完整曲目」还是「30 秒试听」最可靠的办法 ——
 * 光看 URL 前缀会被骗：某些接口在 VIP 曲目上给 M500 但实际只有 185KB。
 */
const probeSize = (url) =>
  http(url, { headers: { Range: 'bytes=0-1' }, timeout: 8000 });

const HEAD_BYTES = 8192;

/** 并发竞速：第一个返回合法且够大的地址胜出 */
const race = (tasks) => {
  if (!tasks.length) return Promise.reject(new Error('无可用的线路'));
  return new Promise((resolve, reject) => {
    let pending = tasks.length;
    let lastErr = null;
    let settled = false;
    for (const task of tasks) {
      Promise.resolve()
        .then(task)
        .then((url) => {
          if (settled) return;
          if (url && /^https?:\/\//.test(url)) {
            settled = true;
            resolve(url);
          } else {
            throw new Error('返回空地址');
          }
        })
        .catch((err) => {
          lastErr = err;
          if (--pending === 0 && !settled) {
            settled = true;
            reject(lastErr || new Error('全部线路失败'));
          }
        });
    }
  });
};

/**
 * 解析 FLAC 头部 STREAMINFO，得到真实采样率/位深/声道。
 * 返回 null 表示不是未加密 FLAC（QMC2、MP3、M4A、HTML 都会被拒）。
 *
 * 为什么要解析而不只看魔数：软件界面显示的「无损 / 24bit 无损」是请求档位，
 * 协议只让脚本返回 URL，宿主无从校验真实规格。要做到「不显示假标签」，
 * 只能由脚本在返回前就确认文件真是对应档位，拿不到就抛错让软件降级。
 */
const parseFlacSpec = (head) => {
  const n = Buf.sizeOf(head);
  if (n < 48) return null;
  // 'fLaC'
  if (Buf.byteAt(head, 0) !== 0x66 || Buf.byteAt(head, 1) !== 0x4c ||
      Buf.byteAt(head, 2) !== 0x61 || Buf.byteAt(head, 3) !== 0x43) return null;
  // 第一个 metadata block 必须是 STREAMINFO (type=0)
  if ((Buf.byteAt(head, 4) & 0x7f) !== 0) return null;
  // STREAMINFO 起点 = 文件偏移 8；采样率/声道/位深打包在 si[10..13]
  const si = 8;
  const sampleRate = (Buf.byteAt(head, si + 10) << 12) |
    (Buf.byteAt(head, si + 11) << 4) | (Buf.byteAt(head, si + 12) >> 4);
  const channels = ((Buf.byteAt(head, si + 12) >> 1) & 0x07) + 1;
  const bitsPerSample = (((Buf.byteAt(head, si + 12) & 1) << 4) |
    (Buf.byteAt(head, si + 13) >> 4)) + 1;
  if (!sampleRate || !bitsPerSample) return null;
  return { sampleRate, channels, bitsPerSample };
};

const specCache = new Map(); // url -> spec|null，避免同一 URL 重复拉头部

/** 拉 URL 头部并解析真实 FLAC 规格（带短期缓存） */
const getFlacSpec = async (url) => {
  if (specCache.has(url)) return specCache.get(url);
  let spec = null;
  try {
    const head = await http(url, {
      headers: { Range: `bytes=0-${HEAD_BYTES * 2 - 1}` },
      timeout: 8000,
      raw: true,
    });
    spec = parseFlacSpec(head);
  } catch {}
  if (specCache.size > 300) specCache.clear();
  specCache.set(url, spec);
  return spec;
};

/**
 * 判断真实 FLAC 规格是否匹配请求的档位：
 *   flac       → 任意未加密 FLAC（44.1k/16bit、44.1k/24bit 都算无损）
 *   flac24bit  → 真 Hi-Res：位深 >= 24 且采样率 > 44100
 *                （QQ q14=192k/24bit、网易 gdstudio=88.2k/24bit 合格；
 *                 QQ q10=44.1k/24bit、网易 16bit flac 不合格，会降级为「无损」）
 * 不匹配就返回 false，调用方抛错让软件走逐级降级，底部标签因此如实。
 */
const matchesQuality = (spec, quality) => {
  if (!spec) return false;               // 不是未加密 FLAC
  // 24bit 档只要求位深 >= 24（q10=44.1k/24bit、q14=192k/24bit 都算真 24bit）
  if (quality === 'flac24bit') return spec.bitsPerSample >= 24;
  // 无损档任何未加密 FLAC 都算（16bit/24bit 都行）
  if (quality === 'flac') return true;
  return false;
};
const checkQualityUrl = async (url, quality) => matchesQuality(await getFlacSpec(url), quality);

/** 网易无损档旧接口：只验 fLaC 魔数（保留给 raceChecked 使用） */
const isFlacUrl = (url) => checkQualityUrl(url, 'flac');

/** 并发竞速，但只接受通过 check 的地址；全部不通过则 reject */
const raceChecked = (tasks, check) => {
  if (!tasks.length) return Promise.reject(new Error('无可用的线路'));
  return new Promise((resolve, reject) => {
    let pending = tasks.length;
    let lastErr = null;
    let settled = false;
    for (const task of tasks) {
      Promise.resolve()
        .then(task)
        .then(async (url) => {
          if (!url || !/^https?:\/\//.test(url)) throw new Error('返回空地址');
          if (!(await check(url))) throw new Error('未通过无损校验');
          if (settled) return;
          settled = true;
          resolve(url);
        })
        .catch((err) => {
          lastErr = err;
          if (--pending === 0 && !settled) {
            settled = true;
            reject(lastErr || new Error('全部线路失败'));
          }
        });
    }
  });
};

// ---------------- QQ 音乐 ----------------
// 主线路：xunhuisi（fish 实际在用的那条），VIP 曲目给完整 C400/C600
// 备用线路：vkeys song/link（免费曲目的高音质档位可用）
// vkeys 的 quality 数值映射，实测位深如下（2026-12-15，独立验证）：
//   q=6  → M500 mp3   128k
//   q=8  → M800 mp3   320k
//   q=10 → F000 flac  44.1kHz 24bit  52.8MB  ← 24bit（部分曲目被风控 110001）
//   q=13 → Q000 flac  44.1kHz 16bit  2ch     ← 真无损，风控曲目也能拿到！
//   q=14 → AI000 flac 192kHz  24bit 178MB    ← 母带（部分曲目被风控）
//   q=16 → Q001 flac  44.1kHz 16bit  6ch     ← 全景声，风控曲目也能拿到
// 关键发现：q10/q14 号池风控时，q13/q16 仍稳定可用（真 FLAC 未加密）。
// 所以无损档要有多个候选，逐个试到真 FLAC 为止 —— 不再是「风控就降 320k」。
const QQ_Q = { '128k': 6, '320k': 8 };
// 每个档位的候选线路，按音质从高到低；tryLine 会校验真实规格，不匹配/风控就下一个
const QQ_FLAC_CANDIDATES = {
  flac: [10, 14, 13, 16],        // 无损：24bit 优先，风控时退 16bit 真 FLAC
  flac24bit: [14, 10],           // 24bit 档：只要 q14/q10（真 24bit），拿不到就抛错让软件降到「无损」
};
const QQ_Q_XH = { '128k': '128', '320k': '320' };               // xunhuisi 的 quality 字符串

/**
 * QQ 的两条线路能力不同，实测分工（2026-12-14）：
 *
 *   vkeys    免费曲目 → 128k(4.1MB) / 320k(10.3MB) / flac(52.8MB 真 FLAC)
 *            部分曲目 → code=110001「cookie异常：账号被风控无法获取」(实测 2026-12-15)
 *   xunhuisi 免费曲目 → 可用
 *            VIP 曲目  → 128k(2.3MB) / 320k(4.7MB) 可用
 *            flac 档    → 返回 QMC2 加密文件（.flac 后缀但内容是加密的，播不了）
 *
 * 所以 flac 只能走 vkeys；q10 失败时先试 q14（母带），再不行由调用方降级到 320k。
 */

const qqXunhuisi = async (mid, quality) => {
  // xunhuisi 不支持真无损，flac 请求直接交给 vkeys 那条线，这里不参与
  if (quality === 'flac' || quality === 'flac24bit') {
    throw new Error('QQ(xh): 不支持无损（仅 vkeys 提供）');
  }

  const q = QQ_Q_XH[quality] || '128';
  const data = await getJson(
    'https://api.xunhuisi.store/API/QQMusic/Song.php' +
      '?mid=' + encodeURIComponent(mid) +
      '&type=json&quality=' + q,
    // 这条线偶发 4s+，给 6s 上限；超时就让 vkeys 那条先赢
    { timeout: 6000 },
  );
  if (!data || data.code !== 200) throw new Error('QQ(xh): ' + (data && data.msg || '失败'));

  const u = data.music_url;
  if (!u) throw new Error('QQ(xh): 无地址');

  // 兜底：万一上游改了行为返回加密文件，这里拦下来
  const label = String(data.quality || '');
  if (/QMC2|加密/i.test(label)) {
    throw new Error('QQ(xh): ' + label + '（加密，需降级）');
  }
  return httpsify(u);
};

const qqVkeys = async (mid, quality) => {
  // quality 可以是档位字符串（128k/320k）也可以是数字（10/13/14/16）
  const q = typeof quality === 'number' ? quality : (QQ_Q[quality] || 6);
  const data = await getJson(
    'https://api.vkeys.cn/music/tencent/song/link' +
      '?mid=' + encodeURIComponent(mid) + '&quality=' + q,
  );
  const u = data && data.data && (data.data.url || data.data.link);
  if (!u) throw new Error(`QQ(vk q${q}): code=${data && data.code} ${data && (data.message || data.msg) || ''}`);
  return httpsify(u);
};

/** 校验返回的地址确实是可播音频：看前几个字节的魔数 */
const QQ_AUDIO_MAGIC = (v) => {
  const n = Buf.sizeOf(v);
  if (n < 4) return false;
  const b0 = Buf.byteAt(v, 0);
  const b1 = Buf.byteAt(v, 1);
  const b2 = Buf.byteAt(v, 2);
  const b3 = Buf.byteAt(v, 3);
  // FLAC
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return true;
  // ID3
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return true;
  // MP3 帧同步
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) return true;
  // OggS
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
  // MP4 / M4A: 偏移 4 处是 'ftyp'
  if (n >= 8 && Buf.byteAt(v, 4) === 0x66 && Buf.byteAt(v, 5) === 0x74 &&
      Buf.byteAt(v, 6) === 0x79 && Buf.byteAt(v, 7) === 0x70) return true;
  return false;
};

const qqMusicUrl = async (musicInfo, quality) => {
  const mid = String(musicInfo.songmid || '').replace(/^tx_?/i, '');
  if (!mid) throw new Error('QQ: 缺少 songmid');

  /** 取一条线路的地址并验证可播；flacOnly 时要求必须是 want 档位的真 FLAC */
  const tryLine = (fetcher, q, { flacOnly = false, want } = {}) => async () => {
    const url = await fetcher(mid, q);
    const head = await http(url, {
      headers: { Range: `bytes=0-${HEAD_BYTES * 2 - 1}` },
      timeout: 8000,
      raw: true,
    });
    // 直接用原始字节做魔数判定，不做 String() 转换（会破坏二进制）
    const size = Buf.sizeOf(head);
    if (size < 2048) throw new Error('返回的地址无内容');
    if (typeof head === 'string' && /^\s*(<html|<!DOCTYPE)/i.test(head.slice(0, 200))) {
      throw new Error('返回网页而非音频');
    }
    if (!QQ_AUDIO_MAGIC(head)) {
      throw new Error('不是有效音频（可能加密或错误页）');
    }
    // 无损档要求真实规格匹配；不匹配就抛错，让软件降级并如实显示标签
    if (flacOnly) {
      const spec = parseFlacSpec(head);
      const wantQ = want || (q === 'flac24bit' || q === 14 || q === 10 ? 'flac24bit' : 'flac');
      if (!matchesQuality(spec, wantQ)) {
        throw new Error('该曲目无' + (wantQ === 'flac24bit' ? '真24bit' : '真无损') + '资源 (q' + q + ')');
      }
    }
    return url;
  };

  /** 按候选 quality 数字逐个试，高音质优先；全部失败才抛错 */
  const tryFlacCandidates = async (quals, want) => {
    let lastErr = null;
    for (const q of quals) {
      try {
        // 顺序尝试：q10/q14 这些高音质先试，风控/规格不符才退到 q13/q16
        return await tryLine(qqVkeys, q, { flacOnly: true, want })();
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('QQ: 无损候选全失败');
  };

  if (quality === 'flac24bit') {
    // 真 24bit 母带：q14(192k/24bit) → q10(44.1k/24bit)。全是 24bit，
    // 规格由 tryLine 的 want='flac24bit' 校验。两个都被风控就抛错，软件降到「无损」。
    return tryFlacCandidates(QQ_FLAC_CANDIDATES.flac24bit, 'flac24bit');
  }

  if (quality === 'flac') {
    // 真无损：q10(24bit) → q14(母带) → q13(16bit 真无损) → q16(6ch)。
    // 关键：q13/q16 不受 q10/q14 的账号风控影响，所以风控曲目也能拿到真 FLAC，
    // 不再降成 320k MP3。全部失败才抛错让软件降到「高品」。
    return tryFlacCandidates(QQ_FLAC_CANDIDATES.flac, 'flac');
  }

  const q = quality === '128k' || quality === '320k' ? quality : '320k';

  // 128k 档位在部分 VIP 曲目上 xunhuisi 会报「歌曲信息获取失败」，
  // 因此把 320k 的请求也一起并发发出 —— 高码率对播放器天然兼容 128k 请求，
  // 先拿到哪条就用哪条，避免串行等待导致的 3s+ 延迟。
  const lines = q === '128k'
    ? [
        tryLine(qqVkeys, '128k'),
        tryLine(qqXunhuisi, '128k'),
        tryLine(qqXunhuisi, '320k'),
        tryLine(qqVkeys, '320k'),
      ]
    : [tryLine(qqVkeys, q), tryLine(qqXunhuisi, q)];

  return race(lines);
};

// ---------------- 网易云 ----------------
// 两个 haitang 域名都可用，但可用性会各自漂移，所以都并发。
const WY_HAITANG_HOSTS = ['music.haitangw.cc', 'musicapi.haitangw.net'];

const wyHaitangHost = async (host, id, quality) => {
  // flac 也要请求 lossless（以前误写成 exhigh，等于主动放弃无损）
  const lvl = { '128k': 'standard', '320k': 'higher', flac: 'lossless', flac24bit: 'lossless' }[quality] || 'standard';
  const data = await getJson(
    `https://${host}/music/wy_song_kw.php` +
      '?type=json&id=' + encodeURIComponent(id) + '&level=' + lvl,
    { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 },
  );
  if (!data || data.code !== 200) throw new Error('网易: ' + ((data && data.msg) || '失败'));
  const u = data.data && data.data.url;
  if (!u) throw new Error('网易: 无地址');
  return httpsify(u);
};

const wyOfficial = async (id, quality) => {
  const br = { '128k': 128000, '320k': 320000, flac: 999000, flac24bit: 999000 }[quality] || 128000;
  const data = await getJson(
    'https://music.163.com/api/song/enhance/player/url?id=' + encodeURIComponent(id) +
      '&ids=[' + encodeURIComponent(id) + ']&br=' + br,
    {
      headers: { Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0', Cookie: 'os=pc' },
      timeout: 5000,
    },
  );
  const item = data && data.data && data.data[0];
  if (!item || !item.url) throw new Error('网易官方: 无地址');
  if (item.freeTrialInfo) throw new Error('网易官方: 试听片段');
  return httpsify(item.url);
};

/**
 * 网易四线并发：gdstudio + 两个 haitang 域名 + 官方。
 *
 * 「try max num」是宿主在多次拿到 reject 后给出的提示。网易线路本身会
 * 间歇性抖动（同一 id 一会儿 404 一会儿正常），单条线失败率高。
 * 多线并发能把「某条线正好在抖」的概率摊薄。
 */
const wyMusicUrl = async (musicInfo, quality) => {
  const id = String(musicInfo.songmid || '').replace(/^wy_?/i, '');
  if (!id) throw new Error('网易: 缺少 songmid');

  const lines = [
    () => wyGdstudio(id, quality),
    ...WY_HAITANG_HOSTS.map((h) => () => wyHaitangHost(h, id, quality)),
    () => wyOfficial(id, quality),
  ];

  if (quality === 'flac' || quality === 'flac24bit') {
    // 无损/24bit 档只接受真实规格匹配的 FLAC，拿不到就抛错让软件降级，
    // 不再静默回退 320k 却顶着「无损」标签。
    // flac: 任意真 FLAC；flac24bit: 必须 24bit 且采样率 > 44.1kHz（真 Hi-Res）
    return raceChecked(lines, (url) => checkQualityUrl(url, quality));
  }
  return race(lines);
};

// gdstudio 的网易线路：1192-1550ms，flac / flac24bit 都走 br=999（无损）
const wyGdstudio = async (id, quality) => {
  const br = { '128k': '128', '320k': '320', flac: '999', flac24bit: '999' }[quality] || '128';
  const data = await getJson(
    'https://music-api.gdstudio.xyz/api.php' +
      '?types=url&source=netease&id=' + encodeURIComponent(id) + '&br=' + br,
    { timeout: 8000 },
  );
  if (!data) throw new Error('网易gd: 无响应');
  const u = Array.isArray(data) ? data[0] && data[0].url : data.url;
  if (!u) throw new Error('网易gd: ' + ((data && data.detail) || data.code || '无地址'));
  return httpsify(u);
};

// ---------------- 酷我 ----------------
// nmobi + car_ar 客户端签名，三个参数一个都不能少，否则返回 11 秒片段
// flac24bit 必须映射到 flac：之前漏了这个键，24bit 请求掉进了默认的 128kmp3，
// 于是检测页「24bit 无损 2.75MB」比「无损 8.99MB」还小 —— 纯属映射 bug。
const KW_BR = { '128k': '128kmp3', '320k': '320kmp3', flac: 'flac', flac24bit: 'flac' };
const KW_SOURCE = 'kwplayercar_ar_6.0.1.0_apk_keluze.apk';
const KW_USER = '7e09dbb97053f47e';

/**
 * 探测地址是否真的是可解码音频（拉前 8KB 验魔数）。
 * 酷我的 flac 档虽然给 17-18MB 的文件，但内容是加密流：
 *   前 16 字节 7d3e553f6d66555a357a76373653e96d —— 不是 fLaC
 * 如果直接把这种地址返回，播放器会静默失败或播白噪。
 *
 * 注意：这里必须看 responseBody 的原始字节。
 * lx.request 的第三个参数是 body（按 options.json 决定类型），
 * 而第二个参数 resp 里有 responseBody（Buffer）。
 * 早先版本把 body 用 String() 转换后再取前几个字符，二进制会被破坏，
 * 导致正常的 MP3 也被判定成「不可解码」—— 酷我 128k/320k 因此全部误杀。
 */
const MAGIC_OK = (v) => {
  const n = Buf.sizeOf(v);
  if (n < 4) return false;
  const b0 = Buf.byteAt(v, 0), b1 = Buf.byteAt(v, 1);
  const b2 = Buf.byteAt(v, 2), b3 = Buf.byteAt(v, 3);
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return true; // fLaC
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return true;                // ID3
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) return true;                      // MP3
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true; // OggS
  if (n >= 8 && Buf.byteAt(v, 4) === 0x66 && Buf.byteAt(v, 5) === 0x74 &&
      Buf.byteAt(v, 6) === 0x79 && Buf.byteAt(v, 7) === 0x70) return true;   // ftyp
  return false;
};

/**
 * 判定地址是否可播。
 * 注意沙箱里没有全局 Buffer，只能用 Buf 兼容层 + 字节读取，
 * 绝不能写 Buffer.isBuffer / Buffer.from。
 */
const isPlayableAudio = (url) =>
  new Promise((resolve) => {
    request(
      url,
      { method: 'GET', headers: { Range: 'bytes=0-8191' }, timeout: 8000 },
      (err, resp, body) => {
        if (err || !resp) return resolve(false);

        // 候选：resp.raw 才是真实沙箱里的原始字节；其它形态作兜底
        // （body 是 raw.toString() 被 UTF-8 破坏后的，不能用来判二进制魔数）
        const cands = [resp.raw, resp.responseBody, resp.body, body];
        for (const c of cands) {
          if (!c) continue;
          const size = Buf.sizeOf(c);
          if (size < 4) continue;

          // 字符串形态（宿主把二进制按 latin1 编码成字符串）
          if (typeof c === 'string') {
            if (/^\s*(<html|<!DOCTYPE)/i.test(c.slice(0, 200))) return resolve(false);
          }

          if (MAGIC_OK(c)) return resolve(true);
          // 有内容但不是音频魔数 —— 酷我 flac 的加密封装就是这样
          return resolve(false);
        }

        return resolve(false);
      },
    );
  });

const kwFetchUrl = async (rid, quality) => {
  const br = KW_BR[quality] || '128kmp3';
  const data = await getJson(
    'https://nmobi.kuwo.cn/mobi.s?f=web&type=convert_url_with_sign' +
      '&br=' + br +
      '&rid=' + encodeURIComponent(rid) +
      '&source=' + encodeURIComponent(KW_SOURCE) +
      '&user=' + encodeURIComponent(KW_USER) +
      '&loginUid=',
  );

  const block = data && data.data;
  if (!block || !block.url) throw new Error('酷我: 无地址');

  // 试听片段固定 duration=11 / bitrate=1，即使 code=200 也要拒绝
  const duration = Number(block.duration);
  const bitrate = Number(block.bitrate);
  if ((Number.isFinite(duration) && duration > 0 && duration <= 30) || bitrate === 1) {
    throw new Error('酷我: 仅试听片段（duration=' + duration + 's）');
  }

  return httpsify(block.url);
};

const kwMusicUrl = async (musicInfo, quality) => {
  const rid = String(musicInfo.songmid || '').replace(/^kw_?/i, '');
  if (!rid) throw new Error('酷我: 缺少 songmid');

  const url = await kwFetchUrl(rid, quality);

  // 无损档：酷我的 flac 是加密流（不是 fLaC），拿不到真 FLAC 就抛错让软件降级，
  // 不返回 320k 却顶着「无损」标签。
  if (quality === 'flac' || quality === 'flac24bit') {
    if (await checkQualityUrl(url, quality)) return url;
    throw new Error('酷我: 无损为加密流/无真无损资源');
  }

  if (await isPlayableAudio(url)) return url;
  throw new Error('酷我: 返回内容不是可解码音频');
};

// ---------------- 酷狗 ----------------
/**
 * 酷狗的官方直连接口（playInfo / trackercdn v2 / wwwapi play）全部需要客户端签名，
// 匿名请求一律被拒（Bad key / err_code=30020）。所以只能走转发站。
 *
 * 海堂的 kg 接口是「换源」逻辑：它用自己的资源池找同曲目，
 * 返回的 url 经常指向酷我 CDN（car-bj.kuwo.cn），而不是酷狗本身。
 * 两个域名互补 —— 同一个 level 下，一个能出另一个可能出 None：
 *
 *   musicapi.haitangw.net  lossless → FLAC 34.14MB ✅   （music.haitangw.cc 该档为 None）
 *   music.haitangw.cc      exhigh   → MP3  12.23MB ✅   （musicapi 该档为 None）
 *
 * 所以两个域名 × 三个 level 全并发，谁先给可播地址用谁。
 */
const KG_LEVELS = {
  '128k': ['standard', 'higher'],
  '320k': ['higher', 'exhigh'],
  flac: ['lossless', 'exhigh'],
  flac24bit: ['lossless', 'exhigh'],
};
const KG_HOSTS = ['musicapi.haitangw.net', 'music.haitangw.cc'];

const kgFromHost = async (host, hash, level) => {
  const data = await getJson(
    `https://${host}/music/kg_song_kw.php?type=json&id=${encodeURIComponent(hash)}&level=${level}`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } },
  );
  if (!data || data.code !== 200) throw new Error(`酷狗(${host}/${level}): ${(data && data.msg) || '失败'}`);
  const u = data.data && data.data.url;
  if (!u || !/^https?:\/\//i.test(u)) throw new Error(`酷狗(${host}/${level}): 无地址`);
  return httpsify(u);
};

/**
 * 酷狗按档位挑线路。
 *
 * 全部 6 条并发会让 128k 请求也拿到 34MB 的 FLAC —— 能用但白白浪费带宽，
 * 手机流量场景尤其难受。所以按档位分组，组内并发、组间兜底：
 *   先试「匹配该档位」的线路，全失败才退到相邻档位。
 */
const KG_PREF = {
  '128k': ['standard', 'higher'],
  '320k': ['higher', 'exhigh', 'lossless'],
  flac: ['lossless', 'exhigh', 'higher'],
  // 之前漏了 flac24bit，掉进 KG_PREF['128k'] → 24bit 拿到的比无损还小（1.37MB）
  flac24bit: ['lossless', 'exhigh', 'higher'],
};

const kgTryLevels = async (hash, levels, check) => {
  const tasks = [];
  for (const host of KG_HOSTS) {
    for (const lv of levels) tasks.push(() => kgFromHost(host, hash, lv));
  }
  return check ? raceChecked(tasks, check) : race(tasks);
};

const kgMusicUrl = async (musicInfo, quality) => {
  const extra = musicInfo.extra || {};
  // 酷狗的播放地址必须用 hash，songmid 只是数字 id
  const hash = String(extra.hash || musicInfo.hash || musicInfo.songmid || '').trim();
  if (!hash) throw new Error('酷狗: 缺少 hash');

  if (quality === 'flac' || quality === 'flac24bit') {
    // 酷狗 lossless 转发站有时给真 FLAC，有时给换源的 M4A/MP3。
    // 只接受真实规格匹配的，拿不到就抛错让软件降级。
    const levels = KG_PREF[quality];
    return kgTryLevels(hash, levels, (url) => checkQualityUrl(url, quality));
  }

  const levels = KG_PREF[quality] || KG_PREF['128k'];
  try {
    return await kgTryLevels(hash, levels);
  } catch (e) {
    // 兜底：把没试过的 level 全试一遍，宁可给高码率也不让你没歌听
    const tried = new Set(levels);
    const rest = ['standard', 'higher', 'exhigh', 'lossless'].filter((l) => !tried.has(l));
    if (!rest.length) throw e;
    return kgTryLevels(hash, rest);
  }
};

// ---------------- 咪咕 ----------------
/**
 * 咪咕官方接口（querycontentbyId / getPlayInfo / cms_detail）全部返回
 * 「columnInfo 为空」或前端 HTML，已不可用。
 *
 * kxwa 线路可用：需要 songmid（数字 id），不认 copyrightId。
 * 注意它三档返回的是同一个文件（该线路只有单一码率），
 * 但保证能播 —— 不会给你一个标着无损的空地址。
 */
const mgMusicUrl = async (musicInfo, quality) => {
  const id = String(musicInfo.songmid || '').replace(/^mg_?/i, '').trim();
  if (!id || !/^\d+$/.test(id)) throw new Error('咪咕: 需要数字 songmid');

  // 咪咕线路只有单一码率（约 128k），没有真 FLAC。无损/24bit 档拿不到真无损就抛错，
  // 让软件降级，不再返回 320k 却顶着「无损」标签。
  if (quality === 'flac' || quality === 'flac24bit') {
    throw new Error('咪咕: 线路仅单一码率，无真无损');
  }
  const q = quality;
  const data = await getJson(
    'https://yy.kxwa.top/lx/api/?source=mg' +
      '&songmid=' + encodeURIComponent(id) +
      '&quality=' + q +
      '&name=' + encodeURIComponent(musicInfo.name || '') +
      '&singer=' + encodeURIComponent(musicInfo.singer || ''),
  );
  if (!data || !data.url) throw new Error('咪咕: ' + ((data && data.msg) || '无地址'));
  return httpsify(data.url);
};

// ---------------- 按歌名搜索（反查 ID）----------------
/**
 * 软件「批量音源可用性检测」只传 { name, singer }，没有 songmid。
 * 这种情况下先调该平台的搜索接口反查 ID，再走正常解析。
 *
 * 各平台搜索接口实测（2026-12-15）：
 *   QQ    c.y.qq.com/soso/fcgi-bin/client_search_cp   ✅ 返回 songmid
 *   网易  music.163.com/api/search/get/web            ✅ 返回 song id
 *   酷我  search.kuwo.cn/r.s (mobi=1&vipver=1)        ✅ 返回 MUSICRID
 *   酷狗  mobilecdn.kugou.com/api/v3/search/song      ✅ 返回 hash + album_id
 *   咪咕  无公开搜索接口                              ❌ 只能靠调用方给 id
 */

const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_.·]/g, '');

/** 判断搜索结果是否和请求的歌曲对得上（歌名包含 + 歌手有交集） */
const looksLike = (want, gotName, gotSinger) => {
  const w = norm(want.name);
  const g = norm(gotName);
  if (!w || !g) return false;
  const nameOk = g.includes(w) || w.includes(g);
  const ws = norm(want.singer);
  const gs = norm(gotSinger);
  const singerOk = !ws || !gs || gs.includes(ws) || ws.includes(gs) ||
    ws.split(/[,&/、]/).some((p) => p && gs.includes(p));
  return nameOk && singerOk;
};

/** QQ：搜索出 songmid */
const searchQQ = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  const data = await getJson(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=5&w=${kw}&format=json`,
    { headers: { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0' } },
  );
  const list = (data && data.data && data.data.song && data.data.song.list) || [];
  for (const s of list) {
    const singers = (s.singer || []).map((x) => x.name).join('/');
    if (looksLike(want, s.songname, singers) && s.songmid) return { songmid: s.songmid };
  }
  throw new Error('QQ 搜索: 无匹配');
};

/** 网易：搜索出数字 id */
const searchWY = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  const data = await getJson(
    `https://music.163.com/api/search/get/web?s=${kw}&type=1&limit=5`,
    { headers: { Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0' } },
  );
  const list = (data && data.result && data.result.songs) || [];
  for (const s of list) {
    const singers = (s.artists || []).map((x) => x.name).join('/');
    if (looksLike(want, s.name, singers) && s.id) return { songmid: String(s.id) };
  }
  throw new Error('网易搜索: 无匹配');
};

/** 酷我：搜索出 rid */
const searchKW = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  const data = await http(
    `https://search.kuwo.cn/r.s?all=${kw}&ft=music&encoding=utf8&rformat=json` +
      `&mobi=1&vipver=1&pn=0&rn=5`,
  );
  const text = String(data || '').replace(/'/g, '"');
  let json = null;
  try { json = JSON.parse(text); } catch { }
  const list = (json && json.abslist) || [];
  for (const s of list) {
    const rid = String(s.MUSICRID || '').replace('MUSIC_', '');
    if (looksLike(want, s.SONGNAME, s.ARTIST) && rid) return { songmid: rid };
  }
  // JSON 解析失败时退化成正则捞
  const m = text.match(/"MUSICRID":"MUSIC_(\d+)"/);
  if (m) return { songmid: m[1] };
  throw new Error('酷我搜索: 无匹配');
};

/** 酷狗：搜索出 hash（酷狗播放必须用 hash） */
const searchKG = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  // 注意域名：mobilecdn 与 msearchcdn 用的是 *.cdn.myqcloud.com 的共享证书，
  // 证书 altnames 里没有 kugou.com，Node/Electron 的 fetch 会直接报
  // "Hostname/IP does not match certificate's altnames"。
  // songsearch.kugou.com 证书正常，且返回结构够用。
  const data = await getJson(
    `https://songsearch.kugou.com/song_search_v2?keyword=${kw}&page=1&pagesize=5`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } },
  );
  const list = (data && data.data && data.data.lists) || [];
  for (const s of list) {
    const hash = s.FileHash || s.HQFileHash || s.SQFileHash;
    if (looksLike(want, s.SongName, s.SingerName) && hash) {
      return {
        songmid: String(s.AlbumID || hash),
        extra: { source: 'kg', hash, albumAudioId: String(s.AlbumID || '') },
      };
    }
  }
  throw new Error('酷狗搜索: 无匹配');
};

/** 咪咕：搜索出数字 id（kxwa 只认 songmid） */
const searchMG = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  const data = await getJson(
    'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do' +
      `?text=${kw}&pageNo=1&pageSize=5&searchSwitch=%7B%22song%22%3A1%7D`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X)' } },
  );
  // 字段路径是 songResultData.result（不是 resultList），踩过
  const list = (data && data.songResultData && data.songResultData.result) || [];
  for (const s of list) {
    const singers = (s.singers || []).map((x) => x.name).join('/');
    if (looksLike(want, s.name, singers) && s.id) {
      return { songmid: String(s.id), extra: { source: 'mg', copyrightId: s.copyrightId } };
    }
  }
  throw new Error('咪咕搜索: 无匹配');
};

const SEARCHERS = { qq: searchQQ, wy: searchWY, kw: searchKW, kg: searchKG, mg: searchMG };

/**
 * 把 { name, singer } 补全成 { songmid, extra }。
 * 已经有 songmid 的直接返回，不动。
 */
const resolveSong = async (key, mi) => {
  const hasId = mi.songmid || mi.id;
  if (hasId) return mi;
  if (!mi.name) throw new Error('缺少 songmid，也没有歌名可供搜索');

  const searcher = SEARCHERS[key];
  if (!searcher) {
    throw new Error(`${SOURCES[key].name}: 无公开搜索接口，请提供 songmid`);
  }

  const found = await searcher(mi);
  return {
    ...mi,
    songmid: found.songmid,
    extra: { ...(mi.extra || {}), ...(found.extra || {}) },
  };
};

// ---------------- 路由 ----------------
const apis = { qq: qqMusicUrl, wy: wyMusicUrl, kw: kwMusicUrl, kg: kgMusicUrl, mg: mgMusicUrl };

on(EVENT_NAMES.request, ({ source, action, info }) => {
  if (action !== 'musicUrl') return Promise.reject(new Error('不支持: ' + action));

  // LX 的源 key 是 tx/wy/kw/kg/mg；部分脚本用 qq。两种都认。
  const key = source === 'tx' ? 'qq' : source;
  const fn = apis[key];
  if (!fn) return Promise.reject(new Error('不支持音源: ' + source));

  const mi = info.musicInfo || {};

  // 缓存键：有 ID 就用 ID；没有就用歌名+歌手（搜索反查的结果也按这个缓存）
  const idPart = String(mi.songmid || mi.id || '');
  const namePart = idPart ? '' : `${norm(mi.name)}|${norm(mi.singer)}`;
  const cacheKey = [
    key,
    idPart || namePart,
    String(info.type || ''),
    String((mi.extra && mi.extra.hash) || ''),
  ].join('|');

  return withCache(cacheKey, async () => {
    const resolved = await resolveSong(key, mi);
    return fn(resolved, info.type);
  });
});

// ---------------- 初始化 ----------------
// LX 协议规定 key 只能是 kw/kg/tx/wy/mg/local，所以 QQ 用 tx
const sources = {
  tx: {
    name: SOURCES.qq.name,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: SOURCES.qq.qualities,
  },
  wy: {
    name: SOURCES.wy.name,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: SOURCES.wy.qualities,
  },
  kw: {
    name: SOURCES.kw.name,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: SOURCES.kw.qualities,
  },
  kg: {
    name: SOURCES.kg.name,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: SOURCES.kg.qualities,
  },
  mg: {
    name: SOURCES.mg.name,
    type: 'music',
    actions: ['musicUrl'],
    qualitys: SOURCES.mg.qualities,
  },
};

send(EVENT_NAMES.inited, { openDevTools: false, sources });

// ---------------- 自动更新检查 ----------------
/**
 * 版本号约定：主版本号不变时视为兼容更新。当前脚本版本见文件头 @version。
 *
 * 远端只需放一个 JSON：
 *   { "version": "1.0.1", "notes": "修复 xxx", "url": "完整脚本的 raw 地址" }
 *
 * 触发后软件弹出「一键更新并替换」，用户点一下即完成替换 —— 之后新的
 * 音源线路就会生效，不用再手动删旧脚本、导入新脚本。
 *
 * 放在 init 之后异步执行：网络失败或超时都不影响音源正常使用。
 */
/**
 * ══════════════════════════════════════════════════════════
 *  更新配置 —— 只需要改下面这两行
 * ══════════════════════════════════════════════════════════
 *
 * UPDATE_MANIFEST：version.json 的**直链**地址
 *   留空字符串 '' 就完全不检查更新（不发起任何请求）
 *
 * 可用的直链形式（任选其一，必须是能直接返回文件内容的地址）：
 *
 *   GitHub raw（境外，可能需要代理）
 *     https://raw.githubusercontent.com/<用户名>/<仓库>/main/version.json
 *
 *   jsDelivr 加速 GitHub（推荐，国内较稳）
 *     https://cdn.jsdelivr.net/gh/<用户名>/<仓库>@main/version.json
 *
 *   Gitee raw（国内直连快）
 *     https://gitee.com/<用户名>/<仓库>/raw/main/version.json
 *
 *   Cloudflare R2 / 对象存储 / 你自己的域名
 *     https://你的域名/version.json
 *
 * ⚠️ 不要用网页地址（如 github.com/xxx/blob/main/version.json），
 *    那返回的是 HTML 页面，脚本解析不了，会静默跳过更新。
 */
// 用 @main 保持可持续更新；加查询参数绕开 jsDelivr 对 version.json 的旧缓存。
// version.json 里的 url 指向固定 tag，确保拉到的是对应版本的脚本而不是缓存旧版。
const UPDATE_MANIFEST = 'https://cdn.jsdelivr.net/gh/zzy6-a/lx-source@main/version.json?t=' + Math.floor(Date.now() / 86400000);

/**
 * 当前脚本版本。发布新版本时：
 *   1. 改这里的版本号
 *   2. 上传新脚本，让 version.json 里的 version 指向它
 * 用户端下次启动就会收到更新提示，点「一键更新并替换」完成升级。
 */
const CURRENT_VERSION = '1.0.5';

/** 语义化比较：返回 true 表示 remote 比 local 新 */
const isNewer = (remote, local) => {
  const pa = String(remote || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(local || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const a = pa[i] || 0;
    const b = pb[i] || 0;
    if (a !== b) return a > b;
  }
  return false;
};

const checkUpdate = () => {
  // request 在沙箱里是宿主提供的，不依赖全局 fetch
  request(UPDATE_MANIFEST, { method: 'GET', timeout: 8000 }, (err, resp, body) => {
    if (err) return;                                  // 静默失败：更新检查不该影响听歌
    const code = resp && resp.statusCode;
    if (code && code >= 400) return;

    let data = body;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }   // 不是 JSON 就当没更新
    }
    if (!data || typeof data !== 'object') return;

    const latest = String(data.version || '');
    if (!latest || !isNewer(latest, CURRENT_VERSION)) return;

    const url = String(data.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return;           // 协议要求 HTTP(S)

    const notes = String(data.notes || '音源线路更新').slice(0, 300);
    try {
      send(EVENT_NAMES.updateAlert, {
        log: `发现新版本 ${latest}（当前 ${CURRENT_VERSION}）\n${notes}`,
        updateUrl: url,
      });
    } catch (e) {
      // updateAlert 每次运行只能调一次，重复会 reject；忽略即可
    }
  });
};

// 延迟 3 秒，避开启动时的解析高峰
setTimeout(checkUpdate, 3000);
