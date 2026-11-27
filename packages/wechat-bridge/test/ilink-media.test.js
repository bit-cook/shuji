'use strict';
/** iLink 媒体协议单测：AES-128-ECB 往返、上传字段、下载续传、枚举映射。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  uploadMedia, buildMediaItem, downloadMedia, mediaDescriptor,
  aesEcbEncrypt, aesEcbDecrypt, ITEM,
} = require('../src/ilink-media');

const KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');

test('AES-128-ECB：加解密往返', () => {
  const plain = Buffer.from('枢机的图片字节'.repeat(20));
  const enc = aesEcbEncrypt(plain, KEY);
  assert.notDeepEqual(enc, plain);
  assert.equal(enc.length % 16, 0, 'PKCS7 补齐到块大小');
  assert.deepEqual(aesEcbDecrypt(enc, KEY), plain);
});

test('uploadMedia：字段形状符合协议（hex aeskey / base64(hex) / 枚举映射）', async () => {
  let seenBody = null;
  const callApi = async (endpoint, body) => {
    seenBody = body;
    assert.equal(endpoint, 'ilink/bot/getuploadurl');
    return { ret: 0, upload_param: 'up-param-xyz' };
  };
  let putBody = null;
  const fetchImpl = async (url, init) => {
    assert.match(url, /encrypted_query_param=up-param-xyz/);
    putBody = Buffer.from(init.body);
    return {
      ok: true, status: 200,
      headers: { get: (k) => (k === 'x-encrypted-param' ? 'dl-param-abc' : null) },
    };
  };
  const data = Buffer.from('文件内容'.repeat(50));
  const up = await uploadMedia(callApi, 'wx-1', data, ITEM.FILE, { token: 'tok', fetchImpl });
  // getuploadurl 的 media_type 是另一套枚举：FILE(4) -> 3
  assert.equal(seenBody.media_type, 3);
  assert.equal(seenBody.rawsize, data.length);
  assert.match(seenBody.aeskey, /^[0-9a-f]{32}$/);
  // 消息里的 aes_key 是 base64(hex 字符串)，不是 base64(密钥字节)
  const decoded = Buffer.from(up.media.aes_key, 'base64').toString('ascii');
  assert.match(decoded, /^[0-9a-f]{32}$/);
  assert.equal(up.media.encrypt_query_param, 'dl-param-abc');
  assert.equal(up.media.encrypt_type, 1);
  // 上传的确实是密文（长度是块大小的倍数，且不等于原文）
  assert.equal(putBody.length % 16, 0);
  assert.notDeepEqual(putBody, data);
  assert.ok(putBody.length >= data.length);
});

test('uploadMedia：图片枚举 IMAGE(2) -> upload 1', async () => {
  const callApi = async (_e, body) => { global.__seen = body; return { ret: 0, upload_full_url: 'https://cdn.invalid/upload?x=1' }; };
  const fetchImpl = async () => ({ ok: true, headers: { get: (k) => (k === 'x-encrypted-param' ? 'p' : null) } });
  await uploadMedia(callApi, 'wx-1', Buffer.from('img'), ITEM.IMAGE, { fetchImpl });
  assert.equal(global.__seen.media_type, 1);
  delete global.__seen;
});

test('uploadMedia：空文件与不支持的类型在发出前拒绝', async () => {
  const callApi = async () => ({ ret: 0, upload_param: 'x' });
  const fetchImpl = async () => ({ ok: true, headers: { get: () => 'p' } });
  await assert.rejects(uploadMedia(callApi, 'wx-1', Buffer.alloc(0), ITEM.IMAGE, { fetchImpl }), /空文件/);
  await assert.rejects(uploadMedia(callApi, 'wx-1', Buffer.from('x'), ITEM.TEXT, { fetchImpl }), /不支持的媒体类型/);
});

test('buildMediaItem：各类型的 item 形状', () => {
  const up = { media: { encrypt_query_param: 'p', aes_key: 'k', encrypt_type: 1 }, md5: 'm', rawsize: 10, cipherSize: 16 };
  assert.equal(buildMediaItem(up, ITEM.IMAGE).type, 2);
  assert.equal(buildMediaItem(up, ITEM.IMAGE).image_item.mid_size, 16);
  assert.equal(buildMediaItem(up, ITEM.FILE, { fileName: 'a/b.txt' }).file_item.file_name, 'a/b.txt');
  assert.equal(buildMediaItem(up, ITEM.FILE).file_item.len, '10');
  assert.equal(buildMediaItem(up, ITEM.VIDEO).type, 5);
  assert.equal(buildMediaItem(up, ITEM.VOICE, { playtimeMs: 3000 }).voice_item.playtime, 3000);
});

test('downloadMedia：解密往返（200 一次读全）', async () => {
  const plain = Buffer.from('下载的图片内容'.repeat(10));
  const enc = aesEcbEncrypt(plain, KEY);
  const fetchImpl = async () => ({
    ok: true, status: 200,
    headers: { get: (k) => (k === 'content-length' ? String(enc.length) : null) },
    arrayBuffer: async () => enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
  });
  const item = {
    type: ITEM.IMAGE,
    image_item: { media: { encrypt_query_param: 'eqp', aes_key: Buffer.from(KEY.toString('hex'), 'ascii').toString('base64') } },
  };
  const out = await downloadMedia(item, ITEM.IMAGE, { fetchImpl });
  assert.deepEqual(out, plain);
});

test('downloadMedia：206 半截后 Range 续传补全', async () => {
  const plain = Buffer.from('断点续传的载荷'.repeat(10));
  const enc = aesEcbEncrypt(plain, KEY);
  const half = Math.floor(enc.length / 2);
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    const range = init.headers.Range;
    if (calls === 1) {
      assert.equal(range, undefined, '首次全量下载不带 Range');
      // 第一趟只给半截（206 + content-range 声明全长）——弱网中断的样子
      const half = enc.subarray(0, Math.floor(enc.length / 2));
      return {
        ok: true, status: 206,
        headers: {
          get: (k) => (k === 'content-range' ? `bytes 0-${half.length - 1}/${enc.length}` : null),
        },
        arrayBuffer: async () => half.buffer.slice(half.byteOffset, half.byteOffset + half.byteLength),
      };
    }
    assert.ok(range, '第二趟必须带 Range 续传');
    const start = Number(range.match(/bytes=(\d+)-/)[1]);
    assert.equal(start, Math.floor(enc.length / 2), 'Range 从已收到的字节数开始');
    const chunk = enc.subarray(start);
    return {
      ok: true, status: 206,
      headers: {
        get: (k) => (k === 'content-range' ? `bytes ${start}-${enc.length - 1}/${enc.length}` : null),
      },
      arrayBuffer: async () => chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength),
    };
  };
  const item = {
    type: ITEM.IMAGE,
    image_item: { media: { encrypt_query_param: 'eqp', aes_key: Buffer.from(KEY.toString('hex'), 'ascii').toString('base64') } },
  };
  const out = await downloadMedia(item, ITEM.IMAGE, { fetchImpl });
  assert.deepEqual(out, plain);
  assert.equal(calls, 2, '半截 + 补全各一次');
});

test('downloadMedia：拿不到密钥或地址时报错', async () => {
  await assert.rejects(
    downloadMedia({ type: ITEM.IMAGE, image_item: { media: {} } }, ITEM.IMAGE, { fetchImpl: async () => ({}) }),
    /AES 密钥/,
  );
  const item = { type: ITEM.IMAGE, image_item: { media: { aes_key: Buffer.from(KEY.toString('hex'), 'ascii').toString('base64') } } };
  await assert.rejects(downloadMedia(item, ITEM.IMAGE, { fetchImpl: async () => ({}) }), /下载地址/);
});

test('mediaDescriptor：人类可读描述', () => {
  assert.equal(mediaDescriptor(ITEM.IMAGE, {}), '图片');
  assert.equal(mediaDescriptor(ITEM.FILE, { file_item: { file_name: 'x.pdf' } }), '文件《x.pdf》');
  assert.equal(mediaDescriptor(ITEM.VIDEO, {}), '视频');
});
