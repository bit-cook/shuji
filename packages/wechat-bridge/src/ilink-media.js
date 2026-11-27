'use strict';
/**
 * 枢机 · iLink 媒体上下行。
 *
 * 协议要点全部实测自社区标准实现（wechat-ilink-muse-bridge，MIT）与对端行为：
 *   - 上行：POST ilink/bot/getuploadurl 申请上传 → AES-128-ECB(PKCS7) 加密
 *     整个文件 → POST 密文到 CDN → 响应头 x-encrypted-param 即下载参数。
 *     两处枚举不一致必须映射：getuploadurl 的 media_type 是 1=IMG/2=VID/
 *     3=FILE/4=VOICE，与消息 item 类型（2=IMAGE/4=FILE/5=VIDEO/3=VOICE）不同。
 *   - aeskey 在 getuploadurl 里传 hex 字符串；消息里 CDNMedia.aes_key 用
 *     base64(hex 字符串)——不是 base64(密钥字节)，差一点服务端就解不开。
 *   - 下行：CDN download 拿密文，AES-128-ECB 解密；中断用 HTTP Range 续传，
 *     指数退避重试（弱网下整文件重下经常死在 90%）。
 *   - 发送前把整个文件读进内存加密（协议要求单次 POST 上传），因此两侧都有
 *     大小上限；超限在读取前就拒绝，好过让进程内存被撑爆。
 */

const crypto = require('node:crypto');

/** 消息 item 类型（与 ilink.js 的 ITEM_TYPE 一致，这里不依赖它以免环）。 */
const ITEM = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
/** getuploadurl 的 media_type 枚举：IMG=1, VID=2, FILE=3, VOICE=4。 */
const UPLOAD_TYPE = { [ITEM.IMAGE]: 1, [ITEM.VIDEO]: 2, [ITEM.FILE]: 3, [ITEM.VOICE]: 4 };
/** 解密后落盘的扩展名。 */
const DL_EXT = { [ITEM.IMAGE]: 'jpg', [ITEM.VOICE]: 'silk', [ITEM.FILE]: 'bin', [ITEM.VIDEO]: 'mp4' };

const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_ATTEMPTS = 4;

function aesEcbEncrypt(data, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesEcbDecrypt(data, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** getuploadurl 响应里 media_type 的键名映射（不同实现可能给全 URL）。 */
function resolveUploadUrl(resp, filekey) {
  if (resp && typeof resp.upload_full_url === 'string' && resp.upload_full_url) {
    return resp.upload_full_url;
  }
  const param = resp && resp.upload_param ? String(resp.upload_param) : '';
  if (!param) return '';
  return `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(param)}&filekey=${encodeURIComponent(filekey)}`;
}

/**
 * 加密并上传一段字节，返回构造消息 item 所需的字段。
 * callApi(endpoint, body, opts) 与 ilink.js 客户端同签名。
 */
async function uploadMedia(callApi, toUserId, data, mediaType, { token, fetchImpl } = {}) {
  if (!data || !data.length) throw new Error('媒体上传：空文件');
  if (data.length > MEDIA_MAX_BYTES) {
    throw new Error(`媒体上传：文件超过上限 ${data.length}>${MEDIA_MAX_BYTES}（协议要求整文件单次上传）`);
  }
  const uploadType = UPLOAD_TYPE[mediaType];
  if (!uploadType) throw new Error(`媒体上传：不支持的媒体类型 ${mediaType}`);
  const key = crypto.randomBytes(16);
  const aeskeyHex = key.toString('hex');
  const filekey = crypto.randomBytes(16).toString('hex');
  const ciphertext = aesEcbEncrypt(data, key);
  const resp = await callApi('ilink/bot/getuploadurl', {
    filekey,
    media_type: uploadType,
    to_user_id: String(toUserId),
    rawsize: data.length,
    rawfilemd5: crypto.createHash('md5').update(data).digest('hex'),
    filesize: ciphertext.length,
    aeskey: aeskeyHex,
    no_need_thumb: true,
  }, { token });
  if (resp && resp.ret && resp.ret !== 0) {
    throw new Error(`getuploadurl ret=${resp.ret} errmsg=${resp.errmsg || '(none)'}`);
  }
  const url = resolveUploadUrl(resp, filekey);
  if (!url) throw new Error(`getuploadurl 未返回上传地址：${JSON.stringify(resp).slice(0, 200)}`);
  const doFetch = fetchImpl || globalThis.fetch;
  const put = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: ciphertext,
  });
  if (!put.ok) throw new Error(`CDN 上传 HTTP ${put.status}`);
  const downloadParam = put.headers.get('x-encrypted-param');
  if (!downloadParam) throw new Error('CDN 上传响应缺少 x-encrypted-param 头');
  return {
    media: {
      encrypt_query_param: downloadParam,
      // 注意：base64(hex 字符串)，不是 base64(密钥字节)
      aes_key: Buffer.from(aeskeyHex, 'ascii').toString('base64'),
      encrypt_type: 1,
    },
    md5: crypto.createHash('md5').update(data).digest('hex'),
    rawsize: data.length,
    cipherSize: ciphertext.length,
  };
}

/** 按媒体类型把 upload 结果包成消息 item。 */
function buildMediaItem(up, mediaType, { fileName = '', playtimeMs = 0 } = {}) {
  if (mediaType === ITEM.IMAGE) {
    return { type: ITEM.IMAGE, image_item: { media: up.media, mid_size: up.cipherSize } };
  }
  if (mediaType === ITEM.VOICE) {
    return {
      type: ITEM.VOICE,
      voice_item: { media: up.media, encode_type: 6, bits_per_sample: 16, sample_rate: 24000, playtime: Number(playtimeMs) || 0 },
    };
  }
  if (mediaType === ITEM.VIDEO) {
    return { type: ITEM.VIDEO, video_item: { media: up.media, video_size: up.cipherSize } };
  }
  return {
    type: ITEM.FILE,
    file_item: { media: up.media, file_name: String(fileName || 'file.bin'), md5: up.md5, len: String(up.rawsize) },
  };
}

/** 从入站 item 里取 AES 密钥（优先 media.aes_key，兼容旧字段 aeskey）。 */
function itemAesKey(item, itemType) {
  const key = { [ITEM.IMAGE]: 'image_item', [ITEM.VOICE]: 'voice_item', [ITEM.FILE]: 'file_item', [ITEM.VIDEO]: 'video_item' }[itemType];
  if (!key) return null;
  const sub = (item && item[key]) || {};
  const media = sub.media || {};
  let b64 = media.aes_key;
  if (!b64 && sub.aeskey) b64 = Buffer.from(String(sub.aeskey), 'hex').toString('base64');
  if (!b64) return null;
  try {
    const text = Buffer.from(String(b64), 'base64').toString('ascii');
    // 协议事实：解出来是 hex 字符串，再按字节读才是真密钥
    if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex');
    const raw = Buffer.from(String(b64), 'base64');
    return raw.length === 16 ? raw : null;
  } catch {
    return null;
  }
}

/** 从入站 item 里取下载 URL（full_url 优先，其次 encrypt_query_param 拼 CDN）。 */
function itemDownloadUrl(item, itemType) {
  const key = { [ITEM.IMAGE]: 'image_item', [ITEM.VOICE]: 'voice_item', [ITEM.FILE]: 'file_item', [ITEM.VIDEO]: 'video_item' }[itemType];
  if (!key) return '';
  const sub = (item && item[key]) || {};
  const media = sub.media || {};
  if (media.full_url) return String(media.full_url);
  if (media.encrypt_query_param) {
    return `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(String(media.encrypt_query_param))}`;
  }
  return '';
}

/**
 * 下载并解密一个入站媒体 item，返回 Buffer。
 * 断点续传：按已拿到的字节数发 Range；服务器忽略 Range（回 200）时以本次
 * 响应为准。指数退避 2s/4s/6s/8s。诊断信息走 stderr 约定由调用方决定——
 * 这里只抛错，不打印。
 */
async function downloadMedia(item, itemType, { fetchImpl, maxBytes = MEDIA_MAX_BYTES } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('当前 Node 无全局 fetch（需要 Node 18+）');
  const aesKey = itemAesKey(item, itemType);
  if (!aesKey) throw new Error('媒体下载：拿不到 AES 密钥');
  const url = itemDownloadUrl(item, itemType);
  if (!url) throw new Error('媒体下载：拿不到下载地址');
  let ciphertext = Buffer.alloc(0);
  let total = null;
  let lastErr = 'no attempt';
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (ciphertext.length) headers.Range = `bytes=${ciphertext.length}-`;
      const res = await doFetch(url, { headers });
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
      const cr = res.headers.get('content-range');
      if (cr && cr.includes('/')) {
        const n = Number(cr.slice(cr.lastIndexOf('/') + 1));
        if (Number.isFinite(n) && n > 0) total = n;
      }
      if (total == null) {
        const cl = res.headers.get('content-length');
        if (cl) {
          const n = Number(cl);
          if (Number.isFinite(n) && n > 0) total = n + (res.status === 206 ? ciphertext.length : 0);
        }
      }
      if (total != null && total > maxBytes) {
        throw new Error(`媒体超过上限 ${total}>${maxBytes}`);
      }
      const chunk = Buffer.from(await res.arrayBuffer());
      ciphertext = (res.status === 206 && ciphertext.length) ? Buffer.concat([ciphertext, chunk]) : chunk;
      if (ciphertext.length > maxBytes) throw new Error(`媒体超过上限 ${ciphertext.length}>${maxBytes}`);
      lastErr = 'ok';
      if (total != null && ciphertext.length >= total) break;
      if (total == null && ciphertext.length) break; // 无长度信息但一次读完
    } catch (e) {
      lastErr = `${e && e.name ? e.name : 'Error'}:${String(e && e.message || e).slice(0, 100)}`;
      if (String(lastErr).includes('超过上限')) throw new Error(lastErr);
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  if (!ciphertext.length) throw new Error(`媒体下载失败 last=${lastErr}`);
  if (total != null && ciphertext.length < total) {
    throw new Error(`媒体下载不完整 ${ciphertext.length}/${total} last=${lastErr}`);
  }
  return aesEcbDecrypt(ciphertext, aesKey);
}

/** 入站媒体的人类可读描述（进审计/收据，替代看不到的二进制）。 */
function mediaDescriptor(itemType, item) {
  if (itemType === ITEM.FILE) {
    const name = (item && item.file_item && item.file_item.file_name) || '';
    return name ? `文件《${name}》` : '文件';
  }
  return { [ITEM.IMAGE]: '图片', [ITEM.VOICE]: '语音', [ITEM.VIDEO]: '视频' }[itemType] || '媒体';
}

module.exports = {
  CDN_BASE_URL, MEDIA_MAX_BYTES, ITEM, UPLOAD_TYPE, DL_EXT,
  aesEcbEncrypt, aesEcbDecrypt, uploadMedia, buildMediaItem, downloadMedia, mediaDescriptor,
};
