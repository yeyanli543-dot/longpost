import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePositiveInt,
  sanitizeRelativeRedirect,
  resolveSafeBaseUrl,
  matchesImageMagicBytes,
} from '../server/common/utils/validation.ts';
import { guardedStreamFetch } from '../server/common/security/outbound-host-guard.ts';
import { toCsvRow } from '../server/common/utils/csv.ts';

describe('请求参数与安全校验工具', () => {
  it('parsePositiveInt 安全处理 NaN / 负数 / 上限', () => {
    assert.equal(parsePositiveInt('abc', 20, 50), 20);
    assert.equal(parsePositiveInt('-5', 1, 50), 1);
    assert.equal(parsePositiveInt('0', 10, 50), 10);
    assert.equal(parsePositiveInt('999', 20, 50), 50);
    assert.equal(parsePositiveInt('7.9', 1, 50), 7);
  });

  it('sanitizeRelativeRedirect 拦截外部跳转与双斜杠', () => {
    assert.equal(sanitizeRelativeRedirect('/article/123'), '/article/123');
    assert.equal(sanitizeRelativeRedirect('https://evil.example'), '/');
    assert.equal(sanitizeRelativeRedirect('//evil.example'), '/');
    assert.equal(sanitizeRelativeRedirect('/\\evil'), '/');
    assert.equal(sanitizeRelativeRedirect('/ok\r\nSet-Cookie: a=1'), '/');
  });

  it('resolveSafeBaseUrl 拒绝非法 Host 与异常协议头', () => {
    const prev = process.env.SITE_URL;
    delete process.env.SITE_URL;
    try {
      assert.equal(resolveSafeBaseUrl({ host: 'evil.com/path@x' }), undefined);
      assert.equal(
        resolveSafeBaseUrl({ 'x-forwarded-host': 'blog.example.com', 'x-forwarded-proto': 'javascript' }),
        'https://blog.example.com',
      );
      assert.equal(
        resolveSafeBaseUrl({ 'x-forwarded-host': 'blog.example.com', 'x-forwarded-proto': 'http' }),
        'http://blog.example.com',
      );
    } finally {
      if (prev !== undefined) process.env.SITE_URL = prev;
    }
  });

  it('matchesImageMagicBytes 拦截伪装为图片的 HTML/脚本', () => {
    assert.equal(matchesImageMagicBytes(Buffer.from('<html><script>'), '.png'), false);
    assert.equal(matchesImageMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), '.png'), true);
    assert.equal(matchesImageMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), '.jpg'), true);
    assert.equal(matchesImageMagicBytes(Buffer.from('GIF89a......'), '.gif'), true);
    assert.equal(matchesImageMagicBytes(Buffer.from('RIFF1234WEBP'), '.webp'), true);
  });

  it('guardedStreamFetch 拒绝内网/环回与非 HTTP(S) 协议', async () => {
    await assert.rejects(() => guardedStreamFetch('http://127.0.0.1:8080/api'), /SSRF|安全拦截/);
    await assert.rejects(() => guardedStreamFetch('http://169.254.169.254/latest/meta-data'), /SSRF|安全拦截/);
    await assert.rejects(() => guardedStreamFetch('file:///etc/passwd'), /安全拦截/);
  });

  it('toCsvRow 防御 Excel 公式注入（供 Newsletter CSV 导出使用）', () => {
    const row = toCsvRow(['=CMD|calc!A0@example.com', 'active', '2026-12-26']);
    assert.ok(row.startsWith("'=CMD"), row);
  });
});
