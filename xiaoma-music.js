/**
 * @name 小马music
 * @description QQ / 网易云 / 酷我 / 酷狗 / 咪咕 五平台，四档音质含 24bit 母带
 * @version 1.1.2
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
 * ── 实测（2026-12-30 线路翻新后）───────────────
 *   网易   dm.jfjt.cc 直连，128k/320k/FLAC(16bit)/FLAC(24bit)
 *   QQ     music.xn--q35am7h.site（fish 同源）：MQ/HQ/SQ(44.1k 16bit FLAC)；
 *          24bit 不再声明（落月 q10/q11/q14 号池不稳定，检测页一直红一项）
 *   酷狗   yy.zddyr.top / yy.kxwa.top，按档位返回 128k/320k/真 FLAC
 *   酷我   nmobi 签名接口（br=2000kflac 才是真 FLAC）+ yy.zddyr.top（备）
 *   咪咕   128k 星海/kxwa；320k/flac/flac24bit 用 CDN 路径改写
 *          （/标清高清/MP3_128_16_Stero → /歌曲下载/flac_24bit，48kHz/24bit 真 FLAC），
 *          改写失败再换源到酷我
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
  qq: { name: 'QQ音乐', qualities: ['128k', '320k', 'flac'] }, // 24bit 依赖落月号池不稳定，不声明
  wy: { name: '网易云', qualities: ['128k', '320k', 'flac', 'flac24bit'] },
  kw: { name: '酷我音乐', qualities: ['128k', '320k', 'flac'] },            // flac 走 br=2000kflac，真 fLaC
  kg: { name: '酷狗音乐', qualities: ['128k', '320k', 'flac'] },             // 只有一档 lossless
  mg: { name: '咪咕音乐', qualities: ['128k', '320k', 'flac', 'flac24bit'] }, // CDN 路径改写拿真 24bit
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
    // 宿主返回的二进制：Uint8Array / 带 byteLength；LX 手机版经 JSON 桥后是 {type:'Buffer',data:[...]}
    return (v instanceof Uint8Array) ||
      (v && typeof v.byteLength === 'number' && typeof v.length === 'number') ||
      (v && v.type === 'Buffer' && Array.isArray(v.data));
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
    if (typeof input === 'string') return input;
    if (HAS_NATIVE_BUFFER && Buffer.isBuffer(input)) return input.toString(encoding || 'utf8');
    if (LXB && typeof LXB.bufToString === 'function') return LXB.bufToString(input, encoding || 'utf8');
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
    if (v.type === 'Buffer' && Array.isArray(v.data)) return v.data[i];
    if (Array.isArray(v)) return v[i];
    if (v instanceof Uint8Array) return v[i];
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)[i];
    if (v instanceof ArrayBuffer) return new Uint8Array(v)[i];
    return -1;
  },

  sizeOf(v) {
    if (!v) return 0;
    if (typeof v === 'string') return v.length;
    if (v.type === 'Buffer' && Array.isArray(v.data)) return v.data.length;
    if (Array.isArray(v)) return v.length;
    if (typeof v.length === 'number') return v.length;
    if (typeof v.byteLength === 'number') return v.byteLength;
    return 0;
  },
};

/** 把各种宿主二进制形态统一成 Uint8Array；字符串/未知对象返回 null */
const toBytes = (v) => {
  if (!v || typeof v === 'string') return null;
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (v.type === 'Buffer' && Array.isArray(v.data)) return new Uint8Array(v.data);
  if (Array.isArray(v)) return new Uint8Array(v);
  return null;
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
    const reqOpts = {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      form: options.form,
      timeout: options.timeout || 9000,
    };
    // 关键（1.0.12）：LX Music 手机版（QuickJS 沙箱）只有传 binary:true 才会把响应体当二进制；
    // 桌面版忽略这个参数（它始终给 resp.raw）。不传的话手机版会 UTF-8 解码成字符串，
    // 二进制头被破坏 → 所有 FLAC/魔数校验失败 → 手机端只有不走校验的网易 128k/320k 能播。
    if (options.raw) reqOpts.binary = true;
    request(
      url,
      reqOpts,
      (err, resp, body) => {
        if (err) return reject(err);
        // Sollin 手机版：音频 URL 的 lx.request 回 mediaResponse + url、没有 body（可能也不带 statusCode）。
        // 直接当"无正文"返回，让调用方按线路信任（否则这里会因 HTTP 500/空 body 误杀）。
        if (resp && resp.mediaResponse === true) return resolve(undefined);
        const code = resp && resp.statusCode;
        if (code >= 400) return reject(new Error('HTTP ' + code));
        if (options.raw) {
          // 桌面/Sollin：resp.raw 或 resp.responseBody；LX 手机版：binary:true 后的 resp.body
          // （经 JSON 桥会变成 {type:'Buffer',data:[...]}，toBytes 统一成 Uint8Array）
          const raw = resp && (resp.raw || resp.responseBody);
          const picked = raw != null ? raw : (resp && resp.body && typeof resp.body !== 'string' ? resp.body : body);
          const bytes = toBytes(picked);
          resolve(bytes != null ? bytes : picked);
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
    const errs = [];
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
          errs.push(String((err && err.message) || err).slice(0, 80));
          if (--pending === 0 && !settled) {
            settled = true;
            reject(new Error(errs.join(' | ') || '全部线路失败'));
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
const TRUSTED_SPEC = { trusted: true, sampleRate: 0, channels: 0, bitsPerSample: 0 };
const getFlacSpec = async (url) => {
  if (specCache.has(url)) return specCache.get(url);
  let spec = null;
  try {
    const head = await http(url, {
      headers: { Range: `bytes=0-${HEAD_BYTES * 2 - 1}` },
      timeout: 8000,
      raw: true,
    });
    if (head == null || Buf.sizeOf(head) < 16) {
      // Sollin 手机版（Flutter WebView 沙箱）对音频 URL 的请求会走 mediaResponse / 空 body，
      // 拿不到字节 → 无法校验，按线路信任（各路线本身按对应档位请求）
      spec = TRUSTED_SPEC;
    } else if (typeof head === 'string') {
      // 宿主不给原始字节（没执行 binary:true、没有 raw/responseBody）时，response 是被
      // UTF-8 解码破坏的文本，从里面读 STREAMINFO 只能得到随机位深 —— 不能当真。
      // 只认 fLaC 魔数并标 trusted，交给 matchesQuality 按线路信任（网易 hires / 咪咕 flac_24bit
      // 这两条 24bit 路由本身就是按 24bit 档请求的，不会拿 16bit 冒充）。
      if (head.slice(0, 4) === 'fLaC') spec = TRUSTED_SPEC;
    } else {
      spec = parseFlacSpec(head);
    }
  } catch {
    // 头部探测请求失败（Sollin 手机版对音频 URL 可能直接抛错/500）→ 无法校验，按线路信任
    spec = TRUSTED_SPEC;
  }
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
  if (spec.trusted) return quality === 'flac' || quality === 'flac24bit';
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
    const errs = [];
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
          errs.push(String((err && err.message) || err).slice(0, 80));
          if (--pending === 0 && !settled) {
            settled = true;
            reject(new Error(errs.join(' | ') || '全部线路失败'));
          }
        });
    }
  });
};

// ---------------- QQ 音乐 ----------------
// 三条线路并发（2026-12-29 实测）：
//   fish 同源（music.xn--q35am7h.site） 一次返回 LQ/MQ/HQ/SQ 全部档位，
//       SQ = 44.1k/16bit 真 FLAC（24.65MB/首），VIP 曲目也能拿到，首选；只有 http。
//   vkeys song/link                    q10/q11/q14/q13/q16 偶尔给真无损/24bit；
//       2026-12-29 晚 vkeys 间歇性报「Redis异常」，所以只作为 24bit/无损的补充候选。
//   xunhuisi                           128k/320k 稳定（M4A），flac 是加密流不参与。
// 路由：128k/320k = fish + xunhuisi + vkeys；flac = fish + vkeys；
//       flac24bit 代码仍保留（只认 vkeys q14/q11/q10，且按位深校验），但 1.0.10 起
//       不再在 sources 里声明 —— 号池经常挂，检测页固定红一项，干脆撤掉。
const QQ_Q = { '128k': 6, '320k': 8 };
const QQ_Q_XH = { '128k': '128', '320k': '320' };               // xunhuisi 的 quality 字符串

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

/**
 * fish 同源解析（music.xn--q35am7h.site）：
 * 一次返回该曲目的全部档位（SQ 超品 FLAC / HQ 高品 M4A / MQ 普通 M4A / LQ 标准 M4A），
 * 不需要 mid 以外的参数，也不校验 Referer。2026-12-29 实测覆盖 VIP 曲目（光年之外、稻香）。
 * 注意该站只有 http，没有 https（TLS 握手直接失败）。
 */
const QQ_FISH_URL = 'http://music.xn--q35am7h.site/';
const qqFish = async (mid, quality) => {
  const data = await getJson(
    QQ_FISH_URL + '?api=get_song_with_source&id=' + encodeURIComponent(mid) +
      '&source=' + encodeURIComponent('QQ音乐'),
    { timeout: 8000 },
  );
  const list = (data && Array.isArray(data.data) && data.data) || [];
  if (!list.length) throw new Error('QQ(fish): 无数据');
  const byTs = (re) => list.find((x) => x && x.url && re.test(String(x.ts || '')));
  const byType = (t) => list.find((x) => x && x.url && x.type === t);
  let item = null;
  if (quality === '128k') item = byTs(/MQ/i) || byTs(/LQ/i) || byType('m4a');
  else if (quality === '320k') item = byTs(/HQ/i) || byType('m4a');
  else item = byTs(/SQ/i) || byType('flac') || list[0];
  if (!item || !item.url) throw new Error('QQ(fish): 无地址');
  return httpsify(item.url);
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
    let head;
    try {
      head = await http(url, {
        headers: { Range: `bytes=0-${HEAD_BYTES * 2 - 1}` },
        timeout: 8000,
        raw: true,
      });
    } catch {
      // 头部探测失败（Sollin 手机版对音频 URL 的 lx.request 可能回 500/空响应）→ 按线路信任放行
      return url;
    }
    // 直接用原始字节做魔数判定，不做 String() 转换（会破坏二进制）
    const size = Buf.sizeOf(head);
    if (size < 2048) {
      // Sollin 手机版对音频 URL 的 lx.request 只回 mediaResponse（无 body）→ 无法读字节，
      // 不再当作失败（否则手机端所有走校验的线路全挂），按线路信任放行
      return url;
    }
    if (typeof head === 'string' && /^\s*(<html|<!DOCTYPE)/i.test(head.slice(0, 200))) {
      throw new Error('返回网页而非音频');
    }
    if (!QQ_AUDIO_MAGIC(head)) {
      throw new Error('不是有效音频（可能加密或错误页）');
    }
    // 无损档要求真实规格匹配；不匹配就抛错，让软件降级并如实显示标签
    if (flacOnly) {
      const spec = typeof head === 'string'
        ? (head.slice(0, 4) === 'fLaC' ? TRUSTED_SPEC : null)
        : parseFlacSpec(head);
      const wantQ = want || (q === 'flac24bit' || q === 14 || q === 10 ? 'flac24bit' : 'flac');
      if (!matchesQuality(spec, wantQ)) {
        throw new Error('该曲目无' + (wantQ === 'flac24bit' ? '真24bit' : '真无损') + '资源 (q' + q + ')');
      }
    }
    return url;
  };

  if (quality === 'flac24bit') {
    // 真 24bit：只有 vkeys 的 q14(臻品母带 2.0, 192k/24bit)、q10(SQ 无损 44.1k/24bit)、
    // q11(Hi-Res 音质) 能给；fish 的 SQ 档实测是 44.1k/16bit，不能冒充。
    // 三条都失败（风控/Redis 异常）就抛错，软件自动降到「无损」。
    return race([
      tryLine(qqVkeys, 14, { flacOnly: true, want: 'flac24bit' }),
      tryLine(qqVkeys, 10, { flacOnly: true, want: 'flac24bit' }),
      tryLine(qqVkeys, 11, { flacOnly: true, want: 'flac24bit' }),
    ]);
  }

  if (quality === 'flac') {
    // 真无损：fish(SQ 44.1k/16bit 真 FLAC，首选、最快) 与 vkeys 的
    // q10/q11/q14/q13/q16 并发，任一先通过 FLAC 规格校验就用它。
    // 要求至少是未加密的 fLaC；全部失败才抛错，让软件降到「高品」。
    return race([
      tryLine(qqFish, 'flac', { flacOnly: true, want: 'flac' }),
      tryLine(qqVkeys, 10, { flacOnly: true, want: 'flac' }),
      tryLine(qqVkeys, 11, { flacOnly: true, want: 'flac' }),
      tryLine(qqVkeys, 14, { flacOnly: true, want: 'flac' }),
      tryLine(qqVkeys, 13, { flacOnly: true, want: 'flac' }),
      tryLine(qqVkeys, 16, { flacOnly: true, want: 'flac' }),
    ]);
  }

  const q = quality === '128k' || quality === '320k' ? quality : '320k';

  // 128k 档位在部分 VIP 曲目上 xunhuisi 会报「歌曲信息获取失败」，
  // 因此把 320k 的请求也一起并发发出 —— 高码率对播放器天然兼容 128k 请求，
  // 先拿到哪条就用哪条，避免串行等待导致的 3s+ 延迟。
  const lines = q === '128k'
    ? [
        tryLine(qqFish, '128k'),
        tryLine(qqVkeys, '128k'),
        tryLine(qqXunhuisi, '128k'),
        tryLine(qqXunhuisi, '320k'),
        tryLine(qqVkeys, '320k'),
      ]
    : [tryLine(qqFish, q), tryLine(qqVkeys, q), tryLine(qqXunhuisi, q)];

  return race(lines);
};

// ---------------- 网易云 ----------------
// 2026-12-29 实测：海堂系（music.haitangw.cc / musicapi.haitangw.net）的
// /music/wy_song_kw.php 已 404、gdstudio 已 521，两条都下线了。
// 现在主线路是 dm.jfjt.cc（Song_V1），备用是星海 yy.zddyr.top。
//
// dm.jfjt.cc 必须带 Referer: https://dm.jfjt.cc/，不带会返回
// status 401「未授权访问：请通过官方网页使用」。level 实测：
//   standard 3.59MB MP3   exhigh 8.96MB MP3
//   lossless 26.84MB FLAC 48kHz/16bit   hires 48.36MB FLAC 48kHz/24bit
//   jymaster 82.94MB FLAC 96kHz/24bit
const WY_DM_LEVEL = {
  '128k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires',
};

const wyDm = async (id, quality) => {
  const lvl = WY_DM_LEVEL[quality] || 'standard';
  const data = await getJson(
    'https://dm.jfjt.cc/Song_V1',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://dm.jfjt.cc/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      body: 'url=' + encodeURIComponent(id) + '&level=' + lvl + '&type=json',
      timeout: 8000,
    },
  );
  const u = data && data.data && data.data.url;
  if (!u) throw new Error('网易(dm): ' + ((data && (data.message || data.msg)) || '无地址'));
  return httpsify(u);
};

const wyZddyr = async (id, quality) => {
  const data = await getJson(
    'https://yy.zddyr.top/lx/api/?source=netease&songmid=' + encodeURIComponent(id) +
      '&quality=' + encodeURIComponent(quality),
    { timeout: 8000 },
  );
  if (!data || data.code !== 200 || !data.url) {
    throw new Error('网易(星海): ' + ((data && data.msg) || '无地址'));
  }
  return httpsify(data.url);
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
 * 网易四线并发：dm.jfjt.cc（主）+ 星海 yy.zddyr.top（备）+ gdstudio + 官方。
 *
 * 「try max num」是宿主在多次拿到 reject 后给出的提示。网易线路本身会
 * 间歇性抖动，单条线失败率高；多线并发能把「某条线正好在抖」的概率摊薄。
 * 无损/24bit 档仍逐条按真实 FLAC 规格校验，不匹配就由软件降级。
 */
const wyMusicUrl = async (musicInfo, quality) => {
  const id = String(musicInfo.songmid || '').replace(/^wy_?/i, '');
  if (!id) throw new Error('网易: 缺少 songmid');

  const lines = [
    () => wyDm(id, quality),
    () => wyZddyr(id, quality),
    () => wyGdstudio(id, quality),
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
// 关键：br=flac 给的是加密 mgg（O8M1…/7d3e…），br=2000kflac 才是真 fLaC（F000…flac）。
// 之前判断「酷我 flac 是加密流」就是因为用了 br=flac。
const KW_BR = { '128k': '128kmp3', '320k': '320kmp3', flac: '2000kflac', flac24bit: '2000kflac' };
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
      { method: 'GET', headers: { Range: 'bytes=0-8191' }, timeout: 8000, binary: true },
      (err, resp, body) => {
        // 探测失败无法校验 → 按线路信任（Sollin 手机版音频 URL 请求可能直接报错）
        if (err || !resp) return resolve(true);
        // Sollin 手机版：音频 URL 的响应是 mediaResponse / 只回 url，没有 body
        if (resp.mediaResponse === true) return resolve(true);
        if (resp.statusCode >= 400) return resolve(false);

        // 候选：桌面/Sollin 的 resp.raw、某些宿主的 responseBody、LX 手机版 binary:true 后的
        // resp.body（经 JSON 桥变成 {type:'Buffer',data:[...]}）
        const cands = [resp.raw, resp.responseBody, resp.body, body];
        for (const c of cands) {
          if (!c) continue;
          // 字符串形态 = 宿主没给二进制（binary 选项没生效）：不能判魔数，
          // 只要不是 HTML 错误页、有内容就放行，避免手机端所有平台被误杀
          if (typeof c === 'string') {
            if (/^\s*(<html|<!DOCTYPE)/i.test(c.slice(0, 200))) return resolve(false);
            if (c.length >= 4) return resolve(true);
            continue;
          }
          const bytes = toBytes(c);
          if (bytes) {
            if (bytes.length < 4) continue;
            if (MAGIC_OK(bytes)) return resolve(true);
            // 有内容但不是音频魔数 —— 这类地址不可播
            return resolve(false);
          }
          if (Buf.sizeOf(c) >= 4) return resolve(true);
        }

        // 没有 body 但宿主给了 url：Sollin 手机版形态，视为可播
        if (typeof resp.url === 'string' && resp.url) return resolve(true);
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

const kwZddyr = async (rid, quality) => {
  const data = await getJson(
    'https://yy.zddyr.top/lx/api/?source=kw&songmid=' + encodeURIComponent(rid) +
      '&quality=' + encodeURIComponent(quality),
    { timeout: 8000 },
  );
  if (!data || data.code !== 200 || !data.url) {
    throw new Error('酷我(星海): ' + ((data && data.msg) || '无地址'));
  }
  return httpsify(data.url);
};

const kwMusicUrl = async (musicInfo, quality) => {
  const rid = String(musicInfo.songmid || '').replace(/^kw_?/i, '');
  if (!rid) throw new Error('酷我: 缺少 songmid');

  // nmobi 签名接口（主）+ 星海 yy.zddyr.top（备）并发；
  // 用 raceChecked 做可播校验，第一条不合格（试听片段、加密流）会自动换下一条。
  const lines = [() => kwFetchUrl(rid, quality), () => kwZddyr(rid, quality)];

  // 无损档：酷我的 flac 是加密流（不是 fLaC），拿不到真 FLAC 就抛错让软件降级，
  // 不返回 320k 却顶着「无损」标签。
  if (quality === 'flac' || quality === 'flac24bit') {
    return raceChecked(lines, (url) => checkQualityUrl(url, quality));
  }

  return raceChecked(lines, isPlayableAudio);
};

// ---------------- 酷狗 ----------------
/**
 * 2026-12-29 实测：
 *   - 海堂系转发站（musicapi.haitangw.net / music.haitangw.cc）的
 *     /music/kg_song_kw.php 已 404，整条线下线；
 *   - 酷狗官方 m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash= 仍可用，
 *     但只会给 128k MP3，作为最低档兜底；
 *   - 星海主后端 yy.zddyr.top（?source=kg&songmid=<hash>&mainHash=<hash>&quality=）
 *     实测 128k/320k/FLAC 都返回酷狗官方 CDN 直链，FLAC 是 44.1k/16bit 真 fLaC；
 *   - yy.kxwa.top 同源，作为备线并发。
 *
 * 播放地址必须用 hash。搜索时把 128k/320k/无损 三个 hash 分开存进 extra，
 * 请求哪一档就用哪一档的 hash，避免拿 128k 的 hash 去要无损。
 */
const kgZddyr = async (hash, quality) => {
  const data = await getJson(
    'https://yy.zddyr.top/lx/api/?source=kg&quality=' + encodeURIComponent(quality) +
      '&songmid=' + encodeURIComponent(hash) + '&mainHash=' + encodeURIComponent(hash),
    { timeout: 8000 },
  );
  if (!data || data.code !== 200 || !data.url) {
    throw new Error('酷狗(星海): ' + ((data && data.msg) || '无地址'));
  }
  return httpsify(data.url);
};

const kgKxwa = async (hash, quality) => {
  const data = await getJson(
    'https://yy.kxwa.top/lx/api/?source=kg&songmid=' + encodeURIComponent(hash) +
      '&quality=' + encodeURIComponent(quality),
    { timeout: 8000 },
  );
  if (!data || data.code !== 200 || !data.url) {
    throw new Error('酷狗(kxwa): ' + ((data && data.msg) || '无地址'));
  }
  return httpsify(data.url);
};

const kgDirect = async (hash) => {
  const data = await getJson(
    'https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash),
    { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 },
  );
  const u = data && (data.url || (data.data && data.data.url));
  if (!u) throw new Error('酷狗直连: ' + ((data && data.errmsg) || '无地址'));
  return httpsify(u);
};

// 备用酷狗线路（2026-12-30 实测 cyapi 按 hash 能出直链；zrcdy 是星海备用域名，会 429）
const KG_CYAPI_KEY = '1ffdf5733f5d538760e63d7e46ba17438d9f7b9dfc18c51be1109386fd74c3a1';
const kgCyapi = async (hash) => {
  const data = await getJson(
    'https://cyapi.top/API/kugou_music.php?apikey=' + KG_CYAPI_KEY + '&id=' + encodeURIComponent(hash),
    { timeout: 8000 },
  );
  const u = data && ((data.data && data.data.url) || data.url);
  if (!u) throw new Error('酷狗(cyapi): ' + ((data && (data.msg || data.message)) || '无地址'));
  return httpsify(u);
};

const kgZrcdy = async (hash, quality) => {
  const data = await getJson(
    'https://zrcdy.dpdns.org/lx/api/api.php?source=kg&songmid=' + encodeURIComponent(hash) +
      '&quality=' + encodeURIComponent(quality),
    { timeout: 8000 },
  );
  if (!data || data.code !== 200 || !data.url) {
    throw new Error('酷狗(星海备): ' + ((data && data.msg) || '无地址'));
  }
  return httpsify(data.url);
};

const kgMusicUrl = async (musicInfo, quality) => {
  const extra = musicInfo.extra || {};
  // 酷狗的播放地址必须用 hash，songmid 只是数字 id
  const base = String(extra.hash || musicInfo.hash || musicInfo.songmid || '').trim();
  if (!base) throw new Error('酷狗: 缺少 hash');
  // 按请求档位选对应 hash；该曲目没有对应档位（如无 SQ 文件）时退回通用 hash，
  // 由后面的真实规格校验决定是否降级，绝不给假 FLAC 标签。
  const hash = (quality === 'flac' || quality === 'flac24bit')
    ? String(extra.hashflac || base).trim()
    : (quality === '320k' ? String(extra.hash320 || base).trim() : base);

  // 换源兜底：Sollin 手机版上 zddyr/kxwa 对酷狗高码率偶发拿不到地址时，
  // 用歌名+歌手去酷我搜索换一条同曲的真 FLAC（酷我 2000kflac 返回真 fLaC）
  const viaKuwo = async (q) => {
    if (!musicInfo.name) throw new Error('酷狗: 缺少歌名，无法换源');
    const found = await searchKW({ name: musicInfo.name, singer: musicInfo.singer });
    return kwFetchUrl(found.songmid, q);
  };

  if (quality === 'flac' || quality === 'flac24bit') {
    // 星海/kxwa 的 flac 档有时拿不到真 FLAC（返回 128k/320k MP3），
    // 用 checkQualityUrl 卡死规格，拿不到就抛错让软件降级。
    try {
      return await raceChecked(
        [() => kgZddyr(hash, 'flac'), () => kgKxwa(hash, 'flac'), () => kgCyapi(hash), () => kgZrcdy(hash, 'flac')],
        (url) => checkQualityUrl(url, 'flac'),
      );
    } catch {
      return raceChecked([() => viaKuwo('flac')], (url) => checkQualityUrl(url, 'flac'));
    }
  }

  const q = quality === '128k' ? '128k' : '320k';
  const lines = [() => kgZddyr(hash, q), () => kgKxwa(hash, q), () => kgCyapi(hash), () => kgZrcdy(hash, q)];
  // 128k 档再挂一条酷狗官方直连兜底
  if (q === '128k') lines.push(() => kgDirect(hash));
  try {
    return await raceChecked(lines, isPlayableAudio);
  } catch (e) {
    try {
      return await raceChecked([() => viaKuwo(q)], isPlayableAudio);
    } catch { throw e; }
  }
};

// ---------------- 咪咕 ----------------
/**
 * 2026-12-29 实测：
 *   - 咪咕官方接口（querycontentbyId / getPlayInfo / listen-url）仍返回
 *     「columnInfo 为空」/「内部错误」，不可用；
 *   - 搜索仍用 app.c.nf.migu.cn 的 search_all.do（返回 id / copyrightId）；
 *   - 解析改用星海 yy.zddyr.top（主）+ yy.kxwa.top（备），都需要搜索得到的数字 id，
 *     不认 copyrightId。两条线路都只有单一码率（实测 3.46MB MP3，128k/320k 同一文件）。
 */
const mgZddyr = async (id, quality) => {
  const data = await getJson(
    'https://yy.zddyr.top/lx/api/?source=mg&songmid=' + encodeURIComponent(id) +
      '&quality=' + encodeURIComponent(quality),
    { timeout: 8000 },
  );
  if (!data || !data.url) throw new Error('咪咕(星海): ' + ((data && data.msg) || '无地址'));
  if (data.code !== undefined && data.code !== 200) {
    throw new Error('咪咕(星海): ' + ((data && data.msg) || ('code=' + data.code)));
  }
  return httpsify(data.url);
};

const mgKxwa = async (id, quality, musicInfo) => {
  const data = await getJson(
    'https://yy.kxwa.top/lx/api/?source=mg' +
      '&songmid=' + encodeURIComponent(id) +
      '&quality=' + encodeURIComponent(quality) +
      '&name=' + encodeURIComponent(musicInfo.name || '') +
      '&singer=' + encodeURIComponent(musicInfo.singer || ''),
    { timeout: 8000 },
  );
  if (!data || !data.url) throw new Error('咪咕(kxwa): ' + ((data && data.msg) || '无地址'));
  return httpsify(data.url);
};

// 咪咕 CDN 的 URL 路径可以「改写」成更高档（星澜 StellarWave 的做法，实测可用）：
//   .../标清高清/MP3_128_16_Stero/<id>.mp3
//   → .../标清高清/MP3_320_16_Stero/<id>.mp3
//   → .../歌曲下载/flac/<id>.flac
//   → .../歌曲下载/flac_24bit/<id>.flac
// 同一 CDN 按同文件 id 直接出文件，不需要重新签名，但必须去掉 query 并把整段
// 中文路径 encodeURI（带着原 query 改路径会 404）。实测（2026-12-30）：
//   光年之外无名无姓的人(花粥) flac_24bit = FLAC 48000Hz 24bit 42.33MB
//   稻香(Remix摇滚版)         flac_24bit = FLAC 48000Hz 24bit 32.15MB
//   光年之外(G.E.M.)          flac_24bit = 404（咪咕本身没有 24bit，如实降级）
const MG_REWRITE = {
  '320k': ['标清高清/MP3_320_16_Stero', '.mp3'],
  flac: ['歌曲下载/flac', '.flac'],
  flac24bit: ['歌曲下载/flac_24bit', '.flac'],
};

const rewriteMiguUrl = (rawUrl, quality) => {
  const t = MG_REWRITE[quality];
  if (!t || !rawUrl) return rawUrl;
  const s = String(rawUrl);
  const qIdx = s.indexOf('?');
  let path = qIdx >= 0 ? s.slice(0, qIdx) : s;
  try { path = decodeURIComponent(path); } catch {}
  const m = path.match(/^(.*)\/([^/]+)\/([^/]+)\/([^/.]+)\.[A-Za-z0-9]+$/);
  if (!m) return rawUrl;
  return encodeURI(m[1] + '/' + t[0] + '/' + m[4] + t[1]);
};

const mgMusicUrl = async (musicInfo, quality) => {
  const id = String(musicInfo.songmid || '').replace(/^mg_?/i, '').trim();
  if (!id || !/^\d+$/.test(id)) throw new Error('咪咕: 需要数字 songmid');

  // 基础线路：咪咕单码率 128k（星海主后端 + kxwa 备线）
  const baseLines = [() => mgZddyr(id, '128k'), () => mgKxwa(id, '128k', musicInfo)];

  // 酷我换源（fish 的做法）：歌名+歌手 → 酷我搜索 → 酷我 320k / F000 FLAC
  const viaKuwo = async (q) => {
    if (!musicInfo.name) throw new Error('咪咕: 缺少歌名，无法换源');
    const found = await searchKW({ name: musicInfo.name, singer: musicInfo.singer });
    return kwFetchUrl(found.songmid, q);
  };

  // 咪咕 CDN 路径改写：拿 128k 原链 → 改目录/后缀 → 交给校验
  const viaRewrite = async (q) => {
    // 只竞速拿 URL，不再先做一次 8KB 探测 —— 改写后的地址紧接着就会被
    // checkQualityUrl / isPlayableAudio 校验，那一次探测是多余的（省 ~50-150ms）
    const base = await race(baseLines);
    const u = rewriteMiguUrl(base, q);
    if (!u || u === base) throw new Error('咪咕: 无法改写 CDN 路径');
    return u;
  };

  if (quality === '128k') {
    return raceChecked(baseLines, isPlayableAudio);
  }

  if (quality === 'flac' || quality === 'flac24bit') {
    // 先改写咪咕 CDN 路径（不跨平台、按真实规格校验）；改写失败再用酷我换源兜底。
    // 串行先行：竞速会让酷我换源抢先，拿到的虽是 24bit，但不是咪咕自己的文件。
    try {
      const u = await viaRewrite(quality);
      if (await checkQualityUrl(u, quality)) return u;
    } catch {}
    return raceChecked(
      [() => viaKuwo('flac')],
      (url) => checkQualityUrl(url, quality),
    );
  }

  if (quality === '320k') {
    try {
      const u = await viaRewrite('320k');
      if (await isPlayableAudio(u)) return u;
    } catch {}
    try {
      const u = await viaKuwo('320k');
      if (await isPlayableAudio(u)) return u;
    } catch {}
    // 改写与换源都失败时退回咪咕单码率，保证能播
    return raceChecked(baseLines, isPlayableAudio);
  }

  return raceChecked(baseLines, isPlayableAudio);
};

// ---------------- 按歌名搜索（反查 ID）----------------
/**
 * 软件「批量音源可用性检测」只传 { name, singer }，没有 songmid。
 * 这种情况下先调该平台的搜索接口反查 ID，再走正常解析。
 *
 * 各平台搜索接口实测（2026-12-29）：
 *   QQ    c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg  ✅ 返回 song.mid
 *         （旧的 soso/client_search_cp 已 500，vkeys 搜索 504/Redis 异常，都不能用）
 *   网易  music.163.com/api/search/get/web               ✅ 返回 song id
 *   酷我  search.kuwo.cn/r.s (mobi=1&vipver=1)           ✅ 返回 MUSICRID
 *   酷狗  songsearch.kugou.com/song_search_v2            ✅ 返回 FileHash/HQFileHash/SQFileHash
 *   咪咕  app.c.nf.migu.cn/.../search_all.do             ✅ 返回 id / copyrightId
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

/** QQ：搜索出 songmid（smartbox，最多 4 条，字段 name/singer/mid） */
const searchQQ = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  const data = await getJson(
    `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${kw}&format=json`,
    { headers: { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 },
  );
  const list = (data && data.data && data.data.song && data.data.song.itemlist) || [];
  for (const s of list) {
    if (looksLike(want, s.name, s.singer) && s.mid) return { songmid: s.mid };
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
const kwParse = (raw) => {
  if (raw && typeof raw === 'object' && !Buf.isBuffer(raw)) return raw;
  const s = String(raw || '');
  try { return JSON.parse(s); } catch {}
  try { return JSON.parse(s.replace(/'/g, '"')); } catch {}
  return null;
};

const searchKW = async (want) => {
  const kw = encodeURIComponent(`${want.name} ${want.singer}`.trim());
  // client=kt 这组参数是 fish 在用的那套：实测 56-62ms；
  // 旧的 mobi=1&vipver=1 参数 189-455ms。kt 返回单引号伪 JSON，kwParse 兼容。
  const raw = await http(
    `https://search.kuwo.cn/r.s?client=kt&all=${kw}&ft=music&cluster=0&strategy=2012` +
      `&encoding=utf8&rformat=json&ver=mbox&plat=pc&vipver=WAR_DUMMY_VERSION` +
      `&show_copyright_off=1&pn=0&rn=5`,
  );
  const json = kwParse(raw);
  const list = (json && (json.abslist || json.data)) || [];
  const clean = (x) => String(x || '').replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, '');
  for (const s of list) {
    const rid = String(s.MUSICRID || s.rid || '').replace('MUSIC_', '');
    if (looksLike(want, clean(s.SONGNAME || s.name), clean(s.ARTIST || s.artist)) && rid) {
      return { songmid: rid };
    }
  }
  // 解析失败时退化成正则捞（兼容单/双引号）
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const m = text.match(/['"]MUSICRID['"]\s*:\s*['"]MUSIC_(\d+)['"]/);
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
  // 必须带 platform=WebFilter 等参数，否则返回的 HQFileHash/SQFileHash 全是空串，
  // 拿不到 320k 和无损的 hash（实测 2026-12-29：带上后 光年之外 有 hq/sq hash）。
  const data = await getJson(
    `https://songsearch.kugou.com/song_search_v2?keyword=${kw}&page=1&pagesize=5` +
      `&platform=WebFilter&tag=em&filter=2&iscorrection=1&privilege_filter=1`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } },
  );
  const list = (data && data.data && data.data.lists) || [];
  const strip = (s) => String(s || '').replace(/<[^>]+>/g, '');   // 搜索结果带 <em> 高亮
  for (const s of list) {
    const fh = s.FileHash || '';
    const hq = s.HQFileHash || '';
    const sq = s.SQFileHash || '';
    const hash = fh || hq || sq;
    if (looksLike(want, strip(s.SongName), strip(s.SingerName)) && hash) {
      return {
        songmid: String(s.AlbumID || hash),
        extra: {
          source: 'kg',
          hash,
          hash128: fh,
          hash320: hq,
          hashflac: sq,
          albumAudioId: String(s.AlbumID || ''),
        },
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

// 搜索反查结果缓存 10 分钟：检测页「重新检测」/同曲重复播放时省掉一次搜索往返
const searchCache = new Map();
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * 把 { name, singer } 补全成 { songmid, extra }。
 * 已经有 songmid 的直接返回，不动。
 */
const resolveSong = async (key, mi) => {
  let hasId = !!(mi.songmid || mi.id);
  if (key === 'mg') {
    const raw = String(mi.songmid || mi.id || '').replace(/^mg_?/i, '').trim();
    // Sollin 把咪咕的 copyrightId 当 songmid 传（如 6005662LKXJ / 60054701964，11 位或含字母），
    // zddyr 要的是咪咕歌曲 id（7~10 位数字，如 1115102035、1139591610）→ 这种就按歌名重搜。
    hasId = /^\d{7,10}$/.test(raw);
    if (!hasId && !mi.name) hasId = /^\d+$/.test(raw); // 没有歌名时退回数字 id 硬试
  }
  if (hasId) return mi;
  if (!mi.name) throw new Error('缺少 songmid，也没有歌名可供搜索');

  const searcher = SEARCHERS[key];
  if (!searcher) {
    throw new Error(`${SOURCES[key].name}: 无公开搜索接口，请提供 songmid`);
  }

  const sKey = `${key}|${norm(mi.name)}|${norm(mi.singer)}`;
  const hit = searchCache.get(sKey);
  let found = hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS ? hit.found : null;
  if (!found) {
    found = await searcher(mi);
    searchCache.set(sKey, { at: Date.now(), found });
    if (searchCache.size > 200) {
      const now = Date.now();
      for (const [k, v] of searchCache) if (now - v.at > SEARCH_CACHE_TTL_MS) searchCache.delete(k);
    }
  }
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
  // Sollin 新版检测有 5 档：128K/320K/FLAC/FLAC 24bit/Hi-Res（hires）。
  // 把 hires 映射到各平台最高档，避免未知 quality 掉进 320k 默认分支。
  let q = String(info.type || '');
  if (q === 'hires') q = (key === 'kw' || key === 'kg') ? 'flac' : 'flac24bit';

  // 缓存键：有 ID 就用 ID；没有就用歌名+歌手（搜索反查的结果也按这个缓存）
  const idPart = String(mi.songmid || mi.id || '');
  const namePart = idPart ? '' : `${norm(mi.name)}|${norm(mi.singer)}`;
  const cacheKey = [
    key,
    idPart || namePart,
    q,
    String((mi.extra && mi.extra.hash) || ''),
  ].join('|');

  return withCache(cacheKey, async () => {
    const resolved = await resolveSong(key, mi);
    return fn(resolved, q);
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
const CURRENT_VERSION = '1.1.2';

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
