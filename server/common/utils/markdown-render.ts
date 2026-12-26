import {
  chartCardToEchartsOption,
  chartHeight,
  splitChartCards,
} from '@shared/chart-card';

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 将 JSON 安全序列化进 HTML <script> 标签，阻断 </script>、反斜杠与行分隔符逃逸 XSS */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data ?? {})
    .replace(/\\/g, '\\\\')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/'/g, '\\u0027')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 将 JSON 安全放入 <script type="application/json"> 标签体中（无需双重转义反斜杠/单引号，
 * 只需防止提前闭合 </script> 与危险字符）。
 */
export function safeJsonScriptContent(data: unknown): string {
  return JSON.stringify(data ?? {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 只放行安全协议（http, https, mailto, 相对路径与锚点）；
 * 阻断 javascript:、data:、vbscript: 等伪协议注入。
 */
export function safeUrl(url: string): string | null {
  const u = String(url || '').trim();
  if (!u) return null;
  if (/^(https?:|mailto:)/i.test(u)) return u;
  if (/^(#|\.{0,2}\/)/.test(u)) return u;
  return null;
}

/** 只放行安全图片地址（http/https 或相对路径） */
export function safeImageUrl(url: string): string | null {
  const u = String(url || '').trim();
  if (!u) return null;
  if (/^https?:/i.test(u)) return u;
  if (/^\.{0,2}\//.test(u)) return u;
  return null;
}

function inlineFormat(raw: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const id = `\u0000LPTOK${tokens.length}\u0000`;
    tokens.push(html);
    return id;
  };

  // 1. 先保护行内代码，避免代码内部符号被二次格式化
  let text = String(raw ?? '').replace(/`([^`\n]+)`/g, (_m, code) =>
    stash(`<code>${escapeHtml(code)}</code>`),
  );

  // 2. 图片（先于链接匹配，并对原始未转义 URL 做协议校验，避免 & 被双重转义）
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) => {
    const safe = safeImageUrl(url);
    if (!safe) return escapeHtml(alt);
    return stash(
      `<img src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}" loading="lazy" />`,
    );
  });

  // 3. 链接
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) => {
    const safe = safeUrl(url);
    if (!safe) return escapeHtml(label);
    return stash(
      `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
    );
  });

  // 4. 转义剩余纯文本，再处理加粗/斜体/删除线
  let escaped = escapeHtml(text);
  escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  escaped = escaped.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  escaped = escaped.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 5. 还原占位符
  return escaped.replace(/\u0000LPTOK(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? '');
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inCode = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignment(separatorLine: string): Array<'left' | 'center' | 'right' | null> | null {
  const trimmed = separatorLine.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return null;
  const cells = splitRow(trimmed);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right' | null> = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else if (c.startsWith(':')) aligns.push('left');
    else aligns.push(null);
  }
  return aligns;
}

export function estimateReadingMinutes(markdown: string): number {
  const plain = String(markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  const cjk = (plain.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
  const latin = (plain.match(/[A-Za-z0-9']+/g) || []).length;
  return Math.max(1, Math.round(cjk / 400 + latin / 200));
}

export function markdownToHtml(markdown: string): string {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let paragraphBuffer: string[] = [];
  let quoteBuffer: string[] = [];
  let activeList: 'ul' | 'ol' | null = null;
  let inCode = false;
  let codeLang = '';
  let codeBuffer: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuffer.length > 0) {
      const text = paragraphBuffer.join(' ').trim();
      if (text) html.push(`<p>${inlineFormat(text)}</p>`);
      paragraphBuffer = [];
    }
  };

  const flushQuote = () => {
    if (quoteBuffer.length > 0) {
      html.push(`<blockquote>${quoteBuffer.map((l) => inlineFormat(l)).join('<br>')}</blockquote>`);
      quoteBuffer = [];
    }
  };

  const closeList = () => {
    if (activeList) {
      html.push(`</${activeList}>`);
      activeList = null;
    }
  };

  const ensureList = (kind: 'ul' | 'ol') => {
    if (activeList !== kind) {
      closeList();
      html.push(`<${kind}>`);
      activeList = kind;
    }
  };

  const flushCode = () => {
    const langClass = codeLang && /^[a-z0-9_+-]+$/i.test(codeLang) ? ` class="language-${escapeHtml(codeLang)}"` : '';
    html.push(`<pre class="code-block"><code${langClass}>${escapeHtml(codeBuffer.join('\n'))}</code></pre>`);
    codeBuffer = [];
    codeLang = '';
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // 围栏代码块（优先处理，内部内容不解释 Markdown 语法）
    const fenceMatch = rawLine.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        flushParagraph();
        flushQuote();
        closeList();
        inCode = true;
        codeLang = fenceMatch[1] || '';
      }
      continue;
    }

    if (inCode) {
      codeBuffer.push(rawLine);
      continue;
    }

    if (trimmed === '') {
      flushParagraph();
      flushQuote();
      closeList();
      continue;
    }

    // 表格（表头行 + 分隔行）
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignment(lines[i + 1]);
      if (aligns) {
        flushParagraph();
        flushQuote();
        closeList();
        const headerCells = splitRow(trimmed);
        const colCount = aligns.length;
        const alignAttr = (idx: number) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '');
        const thead = `<thead><tr>${Array.from({ length: colCount }, (_v, idx) => `<th${alignAttr(idx)}>${inlineFormat(headerCells[idx] ?? '')}</th>`).join('')}</tr></thead>`;
        const bodyRows: string[] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
          const rowCells = splitRow(lines[i]);
          bodyRows.push(`<tr>${Array.from({ length: colCount }, (_v, idx) => `<td${alignAttr(idx)}>${inlineFormat(rowCells[idx] ?? '')}</td>`).join('')}</tr>`);
          i += 1;
        }
        i -= 1; // for 循环会再 +1
        html.push(`<div class="table-wrap"><table>${thead}<tbody>${bodyRows.join('')}</tbody></table></div>`);
        continue;
      }
    }

    // 水平分割线
    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
      flushParagraph();
      flushQuote();
      closeList();
      html.push('<hr>');
      continue;
    }

    // H1 - H6 标题
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      flushParagraph();
      flushQuote();
      closeList();
      const level = headingMatch[1].length;
      html.push(`<h${level}>${inlineFormat(headingMatch[2].trim())}</h${level}>`);
      continue;
    }

    // 引用（连续行合并为同一个 blockquote）
    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushParagraph();
      closeList();
      quoteBuffer.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    // 任务列表
    const taskMatch = rawLine.match(/^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (taskMatch) {
      flushParagraph();
      ensureList('ul');
      const checked = taskMatch[1].toLowerCase() === 'x';
      html.push(
        `<li class="task-item"><input type="checkbox" disabled${checked ? ' checked' : ''}> ${inlineFormat(taskMatch[2])}</li>`,
      );
      continue;
    }

    // 无序列表
    const ulMatch = rawLine.match(/^\s*[-*+]\s+(.*)$/);
    if (ulMatch) {
      flushParagraph();
      ensureList('ul');
      html.push(`<li>${inlineFormat(ulMatch[1])}</li>`);
      continue;
    }

    // 有序列表
    const olMatch = rawLine.match(/^\s*\d+[.)]\s+(.*)$/);
    if (olMatch) {
      flushParagraph();
      ensureList('ol');
      html.push(`<li>${inlineFormat(olMatch[1])}</li>`);
      continue;
    }

    closeList();
    paragraphBuffer.push(trimmed);
  }

  if (inCode) flushCode();
  flushParagraph();
  flushQuote();
  closeList();

  return html.join('\n');
}

export interface ArticleBodyRenderResult {
  html: string;
  /** 正文中的图表数量，用于决定是否加载 echarts */
  chartCount: number;
}

/**
 * 渲染文章正文：普通段落交给 markdown 渲染，```chart 围栏块替换成 echarts 容器。
 */
export function renderArticleBody(
  markdown: string,
  theme: 'light' | 'dark' = 'dark',
): ArticleBodyRenderResult {
  const segments = splitChartCards(markdown ?? '');
  const html: string[] = [];
  let chartCount = 0;

  for (const segment of segments) {
    if (segment.kind === 'markdown') {
      const rendered = markdownToHtml(segment.content).trim();
      if (rendered) html.push(rendered);
      continue;
    }

    if (segment.kind === 'chart') {
      const option = chartCardToEchartsOption(segment.card, theme);
      const height = chartHeight(segment.card);
      html.push(
        `<div class="lp-chart" style="height:${height}px" data-option="${escapeHtml(
          JSON.stringify(option),
        )}"></div>`,
      );
      chartCount += 1;
      continue;
    }

    html.push(
      `<pre class="lp-chart-error"><code>${escapeHtml(
        segment.raw.trim(),
      )}</code></pre>`,
    );
  }

  return { html: html.join('\n'), chartCount };
}

export function formatSize(sizeBytes: number | null): string {
  if (!sizeBytes || sizeBytes <= 0) return '未知大小';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024)
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getFileExt(fileName: string): string {
  const parts = fileName.split('.');
  return parts.length > 1
    ? parts[parts.length - 1].toUpperCase().slice(0, 4)
    : 'FILE';
}

export function formatDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}年${month}月${day}日`;
}
