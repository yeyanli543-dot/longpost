import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '../../database/database.module';
import { userAiSettings } from '../../database/schema';
import { decryptSecret, encryptSecret, maskKey } from '../../common/utils/ai-crypto';
import { evaluateQuota, toDateKey } from '../../common/utils/ai-quota';
import { parseNdjson, parseSse, toGeminiPayload, type LlmProvider } from '../../common/utils/llm-stream';
import { checkOutboundUrl, resolvePublicHost, guardedStreamFetch } from '../../common/security/outbound-host-guard';

export interface AiCredentials {
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  /** 这把 Key 是用户自己的，还是站点公共的 */
  source: 'own' | 'site';
}

export interface AiStatus {
  /** 当前是否至少有一条可用途径 */
  enabled: boolean;
  /** 站点是否配了公共 Key */
  siteAvailable: boolean;
  /** 用户是否托管了自己的 Key */
  hasOwnKey: boolean;
  /** 生效中的服务商 / 模型（用于界面展示） */
  provider: string;
  model: string;
  /** 站点公共额度的上限与今日剩余（自有 Key 时这两项不参与） */
  quota: number;
  used: number;
  remaining: number;
  /** Key 的掩码，方便用户确认「是不是我上次填的那把」 */
  keyMask: string;
}

const DEFAULTS: Record<LlmProvider, { baseUrl: string; model: string }> = {
  openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
  ollama: { baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' },
};

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(@Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase) {}

  // ------------------------------------------------------------ 站点配置

  /**
   * 加密用户 Key 用的 secret。
   *
   * 生产环境没有配置时返回 null —— 宁可「不支持托管」，
   * 也不能用一个人人皆知的常量去加密别人的 API Key。
   */
  private get secret(): string | null {
    const configured = (process.env.AI_KEY_SECRET || process.env.JWT_SECRET || '').trim();
    if (configured) return configured;
    if (process.env.NODE_ENV === 'production') return null;
    return 'longpost-dev-secret';
  }

  private get siteProvider(): LlmProvider {
    const raw = (process.env.AI_SITE_PROVIDER || 'gemini').toLowerCase();
    return raw === 'openai' || raw === 'ollama' ? raw : 'gemini';
  }

  private get siteBaseUrl(): string {
    const preset = DEFAULTS[this.siteProvider];
    return (process.env.AI_SITE_BASE_URL || preset.baseUrl).replace(/\/+$/, '');
  }

  private get siteModel(): string {
    return process.env.AI_SITE_MODEL || DEFAULTS[this.siteProvider].model;
  }

  private get siteKey(): string {
    if (process.env.AI_SITE_KEY) return process.env.AI_SITE_KEY.trim();
    // 兼容早期原型里的变量名
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  private get quotaLimit(): number {
    const raw = Number(process.env.AI_DAILY_QUOTA ?? '20');
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 20;
  }

  /** 站点是否具备提供公共额度的条件 */
  get siteAvailable(): boolean {
    if (!this.siteKey) return false;
    // ollama 跑在服务器上没意义（等于把本机模型暴露给所有人），站点模式只支持云厂商
    return this.siteProvider !== 'ollama';
  }

  // ------------------------------------------------------------ 用户配置

  private async getRow(userId: string) {
    const rows = await this.db
      .select()
      .from(userAiSettings)
      .where(eq(userAiSettings.userId, userId))
      .limit(1);
    return rows[0] ?? null;
  }

  private async upsertRow(userId: string, patch: Partial<typeof userAiSettings.$inferInsert>) {
    await this.db
      .insert(userAiSettings)
      .values({ userId, ...patch })
      .onConflictDoUpdate({
        target: userAiSettings.userId,
        set: { ...patch, updatedAt: new Date() },
      });
  }

  async getStatus(userId: string): Promise<AiStatus> {
    const row = await this.getRow(userId);
    const secret = this.secret;
    const ownKey = secret ? decryptSecret(row?.keyCipher, secret) : null;
    const today = toDateKey();
    const decision = evaluateQuota(
      row?.quotaDate ? { date: row.quotaDate, count: row.quotaCount } : null,
      today,
      this.quotaLimit,
    );

    const useOwn = Boolean(ownKey);
    const provider = useOwn ? (row?.provider as LlmProvider) || 'openai' : this.siteProvider;
    const model = (useOwn ? row?.model : this.siteModel) || DEFAULTS[provider].model;

    return {
      enabled: useOwn || this.siteAvailable,
      siteAvailable: this.siteAvailable,
      hasOwnKey: useOwn,
      provider,
      model,
      quota: this.quotaLimit,
      used: decision.used,
      remaining: decision.remaining,
      keyMask: maskKey(ownKey),
    };
  }

  /** 校验用户自定义的 AI 接口地址，阻止 SSRF（禁止访问内网/环回/云元数据地址） */
  private async assertSafeBaseUrl(provider: LlmProvider, rawBaseUrl: string): Promise<string> {
    const cleaned = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (provider === 'ollama' && process.env.AI_ALLOW_LOCAL_OLLAMA !== 'true') {
      throw new BadRequestException(
        '服务端模式默认不允许代理访问本机 Ollama（如需开启请配置 AI_ALLOW_LOCAL_OLLAMA=true）',
      );
    }
    const urlCheck = checkOutboundUrl(cleaned);
    if (!urlCheck.ok || !urlCheck.url) {
      throw new BadRequestException(urlCheck.reason || 'AI 服务地址不被允许');
    }
    const resolved = await resolvePublicHost(urlCheck.url.hostname);
    if (!resolved.ok) {
      throw new BadRequestException(resolved.reason || 'AI 服务地址不被允许');
    }
    return cleaned;
  }

  /** 保存 / 清除用户自带的 Key */
  async saveOwnKey(
    userId: string,
    input: { provider?: string; baseUrl?: string; model?: string; apiKey?: string },
  ): Promise<AiStatus> {
    const row = await this.getRow(userId);
    const nextProvider = (input.provider as LlmProvider) || (row?.provider as LlmProvider) || 'openai';
    if (!DEFAULTS[nextProvider]) {
      throw new BadRequestException('不支持的服务商');
    }

    const candidateBaseUrl = input.baseUrl?.trim() || row?.baseUrl || DEFAULTS[nextProvider].baseUrl;
    const isClearingKey = typeof input.apiKey === 'string' && !input.apiKey.trim();
    const validatedBaseUrl = isClearingKey
      ? candidateBaseUrl.replace(/\/+$/, '')
      : await this.assertSafeBaseUrl(nextProvider, candidateBaseUrl);

    const patch: Partial<typeof userAiSettings.$inferInsert> = {
      provider: nextProvider,
      baseUrl: validatedBaseUrl,
      model: input.model?.trim() || row?.model || DEFAULTS[nextProvider].model,
    };

    if (typeof input.apiKey === 'string') {
      const trimmed = input.apiKey.trim();
      if (trimmed) {
        const secret = this.secret;
        if (!secret) {
          throw new BadRequestException(
            '服务端未配置 AI_KEY_SECRET（或 JWT_SECRET），暂时无法安全托管个人 Key',
          );
        }
        patch.keyCipher = encryptSecret(trimmed, secret);
      } else {
        patch.keyCipher = null;
      }
    }

    await this.upsertRow(userId, patch);
    return this.getStatus(userId);
  }

  // ------------------------------------------------------------ 额度与调用

  /** 决定这次请求走谁的 Key；没有可用配置时返回 null */
  async resolveCredentials(userId: string): Promise<AiCredentials | null> {
    const row = await this.getRow(userId);
    const secret = this.secret;
    const ownKey = secret ? decryptSecret(row?.keyCipher, secret) : null;

    if (ownKey) {
      const provider = (row?.provider as LlmProvider) || 'openai';
      return {
        provider,
        baseUrl: (row?.baseUrl || DEFAULTS[provider].baseUrl).replace(/\/+$/, ''),
        model: row?.model || DEFAULTS[provider].model,
        apiKey: ownKey,
        source: 'own',
      };
    }

    if (!this.siteAvailable) return null;

    return {
      provider: this.siteProvider,
      baseUrl: this.siteBaseUrl,
      model: this.siteModel,
      apiKey: this.siteKey,
      source: 'site',
    };
  }

  /**
   * 原子扣减额度（仅站点公共 Key 会扣）。
   * 使用单条 PostgreSQL 条件 UPSERT 防止并发请求穿透每日限额；
   * 先扣再请求：这样中途断流也不会被白嫖。
   */
  async chargeQuota(userId: string, creds: AiCredentials): Promise<{ allowed: boolean; remaining: number; used: number }> {
    if (creds.source === 'own') {
      return { allowed: true, remaining: -1, used: 0 };
    }

    if (this.quotaLimit <= 0) {
      return { allowed: false, remaining: 0, used: 0 };
    }

    const today = toDateKey();
    const limit = this.quotaLimit;

    const updated = await this.db
      .insert(userAiSettings)
      .values({
        userId,
        quotaDate: today,
        quotaCount: 1,
      })
      .onConflictDoUpdate({
        target: userAiSettings.userId,
        set: {
          quotaDate: today,
          quotaCount: sql`CASE WHEN ${userAiSettings.quotaDate} = ${today} THEN ${userAiSettings.quotaCount} + 1 ELSE 1 END`,
          updatedAt: new Date(),
        },
        setWhere: sql`${userAiSettings.quotaDate} IS DISTINCT FROM ${today} OR ${userAiSettings.quotaCount} < ${limit}`,
      })
      .returning({ quotaCount: userAiSettings.quotaCount });

    if (updated.length === 0) {
      return { allowed: false, remaining: 0, used: limit };
    }

    const used = Number(updated[0].quotaCount || 0);
    return { allowed: true, remaining: Math.max(0, limit - used), used };
  }

  /** 发起流式请求，逐段回调；返回完整文本 */
  async stream(
    creds: AiCredentials,
    messages: Array<{ role: string; content: string }>,
    onDelta: (text: string) => void,
    signal: AbortSignal,
  ): Promise<string> {
    const timeout = AbortSignal.timeout(120_000);
    const combined = AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
    const isOwn = creds.source === 'own';

    // 用户自带 Key 的目标地址必须通过连接期 SSRF 守卫（防 DNS rebinding 与重定向绕过）
    const doFetch = async (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<Response> => {
      if (isOwn && !(creds.provider === 'ollama' && process.env.AI_ALLOW_LOCAL_OLLAMA === 'true')) {
        await this.assertSafeBaseUrl(creds.provider, creds.baseUrl);
        return guardedStreamFetch(url, init);
      }
      return fetch(url, { ...init, redirect: 'manual' });
    };

    if (creds.provider === 'ollama') {
      const res = await doFetch(`${creds.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: creds.model, messages, stream: true }),
        signal: combined,
      });
      if (!res.ok) throw new BadRequestException(await this.describeError(res));
      return parseNdjson(res, onDelta);
    }

    if (creds.provider === 'gemini') {
      const url = `${creds.baseUrl}/v1beta/models/${encodeURIComponent(creds.model)}:streamGenerateContent?alt=sse`;
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': creds.apiKey },
        body: JSON.stringify(toGeminiPayload(messages)),
        signal: combined,
      });
      if (!res.ok) throw new BadRequestException(await this.describeError(res));
      return parseSse(res, onDelta);
    }

    const res = await doFetch(`${creds.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(creds.apiKey ? { Authorization: `Bearer ${creds.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: creds.model, messages, stream: true, temperature: 0.7 }),
      signal: combined,
    });
    if (!res.ok) throw new BadRequestException(await this.describeError(res));
    return parseSse(res, onDelta);
  }

  private async describeError(res: Response): Promise<string> {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      detail = '';
    }
    this.logger.warn(`AI 上游返回 ${res.status}: ${detail}`);
    return `AI 上游返回异常: HTTP ${res.status}${detail ? ' · ' + detail : ''}`;
  }
}
