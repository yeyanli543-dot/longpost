import { BadRequestException } from '@nestjs/common';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUUID(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function validateUUIDParam(value: string, paramName: string): void {
  if (!isValidUUID(value)) {
    throw new BadRequestException(`无效的 ${paramName} 格式`);
  }
}

/** 安全解析正整数分页参数，避免 NaN 或负数流入 SQL LIMIT / OFFSET */
export function parsePositiveInt(
  raw: string | number | undefined | null,
  fallback: number,
  max?: number,
): number {
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  const floored = Math.floor(n);
  return typeof max === 'number' ? Math.min(floored, max) : floored;
}

/** 仅允许站内相对路径跳转，阻断 open redirect（如 https://evil.com 或 //evil.com） */
export function sanitizeRelativeRedirect(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  if (/[\r\n\x00-\x1f]/.test(trimmed)) return fallback;
  return trimmed;
}

const VALID_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;
const VALID_IPV6_HOST_RE = /^\[[0-9a-f:]+\](?::\d{1,5})?$/i;

/**
 * 校验并拼接请求基址，阻断 X-Forwarded-Host / X-Forwarded-Proto 注入。
 * 若显式配置 SITE_URL / APP_URL，优先使用可信配置。
 */
export function resolveSafeBaseUrl(
  headers: Record<string, string | string[] | undefined>,
  fallbackProtocol = 'https',
): string | undefined {
  const configured = (process.env.SITE_URL || process.env.APP_URL || '').trim();
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return `${u.protocol}//${u.host}`;
      }
    } catch {
      // fall through
    }
  }

  const pick = (key: string): string => {
    const v = headers[key];
    const first = Array.isArray(v) ? v[0] : v;
    return String(first || '').split(',')[0].trim();
  };

  const host = pick('x-forwarded-host') || pick('host');
  if (!host || (!VALID_HOST_RE.test(host) && !VALID_IPV6_HOST_RE.test(host))) {
    return undefined;
  }

  const rawProto = (pick('x-forwarded-proto') || pick('x-forwarded-scheme') || fallbackProtocol).toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  return `${proto}://${host}`;
}

/** 根据文件魔数校验图片真实格式（防止把 HTML/脚本改成 .png 后绕过后缀白名单） */
export function matchesImageMagicBytes(buf: Buffer, ext: string): boolean {
  if (!buf || buf.length < 4) return false;
  const e = ext.toLowerCase();
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (e === '.png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  // JPEG: FF D8 FF
  if (e === '.jpg' || e === '.jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  // GIF: GIF87a / GIF89a
  if (e === '.gif') {
    const sig = buf.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  // WEBP: RIFF....WEBP
  if (e === '.webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  // BMP: BM
  if (e === '.bmp') {
    return buf[0] === 0x42 && buf[1] === 0x4d;
  }
  // AVIF: ....ftyp(avif|avis|mif1|msf1)
  if (e === '.avif') {
    if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
    const brand = buf.subarray(8, 12).toString('ascii');
    return brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1';
  }
  return false;
}

