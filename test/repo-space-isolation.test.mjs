import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRepo } = require('../desktop/lib/repo.js');
const { createFsBackend } = require('../desktop/lib/backend-fs.js');

function createMemBackend() {
  const mem = { articles: [], settings: {}, files: [] };
  return {
    mem,
    readArticles: async () => mem.articles,
    writeArticles: async (list) => { mem.articles = list; },
    readSettings: async () => mem.settings,
    writeSettings: async (obj) => { mem.settings = obj; },
    importFile: async () => ({}),
    listFiles: async () => mem.files,
    readFileBlob: async () => null,
    dataDir: () => '/mem',
    filesDir: () => '/mem/files',
  };
}

/** 与旧版 repo.js 相同的 enc1: 编码，用于验证历史数据读取与无感迁移 */
function legacyEnc1(plain, spaceKey) {
  let state = 0x9e3779b9;
  for (let i = 0; i < spaceKey.length; i += 1) {
    state = Math.imul(state ^ spaceKey.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  let out = 'enc1:';
  for (let i = 0; i < plain.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const mask = (state >>> 16) & 0xffff;
    const enc = (plain.charCodeAt(i) ^ mask) & 0xffff;
    out += enc.toString(16).padStart(4, '0');
  }
  return out;
}

describe('桌面仓库多空间隔离与附件安全', () => {
  it('阻止跨空间覆盖、彻底删除或篡改提议，且不误删私密附件', async () => {
    const backend = createMemBackend();
    const repo = createRepo(backend);

    await repo.setSettings({ authUser: { provider: 'passcode', code: 'SPACEA' } });
    const artA = await repo.saveArticle({ title: 'A 的私密', content: '![图](lp://files/secret.png)' });
    backend.mem.files.push({ stored: 'secret.png', size: 100 });
    await repo.saveProposals(artA.id, [{ id: 'p1', resolved: false }]);

    // 确认落盘字段为 AES-256-GCM enc2: 而非明文或 enc1:
    const storedRaw = backend.mem.articles[0];
    assert.ok(storedRaw.title.startsWith('enc2:'), 'title 应以 enc2: 开头');
    assert.ok(storedRaw.content.startsWith('enc2:'), 'content 应以 enc2: 开头');
    assert.ok(!storedRaw.content.includes('secret.png'), '密文中不应包含明文文件名');

    // listUnresolvedProposals 必须返回解密后的标题
    const unresolved = await repo.listUnresolvedProposals();
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].title, 'A 的私密');

    // 切换到空间 B
    await repo.setSettings({ authUser: { provider: 'passcode', code: 'SPACEB' } });
    assert.equal(await repo.saveArticle({ id: artA.id, title: '被篡改', content: 'x' }), null);
    assert.equal((await repo.purgeArticle(artA.id)).ok, false);
    assert.deepEqual(await repo.getProposals(artA.id), []);
    assert.deepEqual(await repo.saveProposals(artA.id, []), []);
    assert.deepEqual(await repo.listOrphanFiles(), []);

    // 切回空间 A，文章与提议完好无损
    await repo.setSettings({ authUser: { provider: 'passcode', code: 'SPACEA' } });
    const reloaded = await repo.getArticle(artA.id);
    assert.equal(reloaded.title, 'A 的私密');
    assert.equal((await repo.getProposals(artA.id)).length, 1);
    assert.deepEqual(await repo.listOrphanFiles(), []);
  });

  it('enc2: 随机 IV、防篡改且与浏览器 WebCrypto AES-256-GCM 线格式完全互通', async () => {
    const backend = createMemBackend();
    const repo = createRepo(backend);
    await repo.setSettings({ authUser: { provider: 'passcode', code: 'KEYTEST' } });

    const a1 = await repo.saveArticle({ title: '相同标题', content: '相同正文内容 🔐' });
    await repo.saveArticle({ title: '相同标题', content: '相同正文内容 🔐' });
    assert.notEqual(backend.mem.articles[0].content, backend.mem.articles[1].content, '随机 IV 应保证密文不同');

    // 使用 WebCrypto（模拟浏览器/Android WebView）解密 Node 侧生成的 enc2: 密文
    const rawCipher = backend.mem.articles[0].content;
    const packed = Uint8Array.from(Buffer.from(rawCipher.slice(5), 'base64'));
    const iv = packed.subarray(0, 12);
    const body = packed.subarray(12);
    const enc = new TextEncoder();
    const baseKey = await globalThis.crypto.subtle.importKey('raw', enc.encode('code:KEYTEST'), 'PBKDF2', false, ['deriveKey']);
    const webKey = await globalThis.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('longpost-space-aes256gcm-v2'), iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
    const decrypted = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, webKey, body);
    assert.equal(new TextDecoder().decode(decrypted), '相同正文内容 🔐');

    // 篡改密文后 GCM 认证失败，应返回空串而不是损坏字符
    const tampered = Buffer.from(rawCipher.slice(5), 'base64');
    tampered[tampered.length - 1] ^= 0xff;
    const targetIdx = backend.mem.articles.findIndex((a) => a.id === a1.id);
    backend.mem.articles[targetIdx].content = 'enc2:' + tampered.toString('base64');
    const bad = await repo.getArticle(a1.id);
    assert.equal(bad.content, '');
  });

  it('兼容读取历史 enc1: 文章并在重新保存时无感升级为 enc2:', async () => {
    const backend = createMemBackend();
    const repo = createRepo(backend);
    const spaceKey = 'code:LEGACY';
    await repo.setSettings({ authUser: { provider: 'passcode', code: 'LEGACY' } });

    const created = await repo.saveArticle({ title: '占位', content: '占位' });
    // 手工改写为旧版 enc1: 密文
    backend.mem.articles[0].title = legacyEnc1('历史标题', spaceKey);
    backend.mem.articles[0].content = legacyEnc1('历史正文', spaceKey);
    backend.mem.articles[0].summary = legacyEnc1('历史正文', spaceKey);

    const readBack = await repo.getArticle(created.id);
    assert.equal(readBack.title, '历史标题');
    assert.equal(readBack.content, '历史正文');

    await repo.saveArticle({ id: created.id, title: '历史标题', content: '历史正文（已升级）' });
    assert.ok(backend.mem.articles[0].title.startsWith('enc2:'));
    assert.ok(backend.mem.articles[0].content.startsWith('enc2:'));
    assert.equal((await repo.getArticle(created.id)).content, '历史正文（已升级）');
  });

  it('backend-fs 阻止 ../ 路径穿越读取或删除 files/ 外的文件', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-fs-test-'));
    try {
      const backend = createFsBackend();
      backend.setBase(tmp);
      backend.writeArticles([{ id: '1', title: 'safe', content: 'keep me' }]);

      assert.equal(backend.readFileBlob('../articles.json'), null);
      assert.equal(backend.readFileBlob('..\\articles.json'), null);
      assert.equal(backend.deleteFile('../articles.json'), false);
      assert.equal(backend.fileSize('../articles.json'), 0);
      assert.equal(backend.readArticles().length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
