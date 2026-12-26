import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  markdownToHtml,
  renderArticleBody,
  safeJsonScriptContent,
  safeJsonForScript,
  estimateReadingMinutes,
} from '../server/common/utils/markdown-render.ts';
import { buildArticleHtml } from '../server/common/utils/article-template.ts';

describe('SSR Markdown 渲染器升级', () => {
  it('正确渲染有序列表 <ol> 与无序列表 <ul>', () => {
    const md = '1. 第一项\n2. 第二项\n\n- 无序一\n- 无序二';
    const html = markdownToHtml(md);
    assert.ok(html.includes('<ol>\n<li>第一项</li>\n<li>第二项</li>\n</ol>'), html);
    assert.ok(html.includes('<ul>\n<li>无序一</li>\n<li>无序二</li>\n</ul>'), html);
  });

  it('围栏代码块转义 HTML 且内部 # 不被解析为标题', () => {
    const md = '```ts\n# 不是标题\nconst x = 1 < 2;\n```';
    const html = markdownToHtml(md);
    assert.ok(html.includes('<pre class="code-block"><code class="language-ts">'), html);
    assert.ok(html.includes('const x = 1 &lt; 2;'), html);
    assert.ok(!html.includes('<h1>'), html);
  });

  it('支持 H1-H6、分割线、删除线、任务列表与 GFM 表格对齐', () => {
    const md = [
      '#### 四级标题',
      '---',
      '这是 ~~旧文字~~ 文本',
      '- [x] 已完成',
      '- [ ] 待办',
      '| 名称 | 数值 |',
      '| :--- | ---: |',
      '| 甲 | 42 |',
    ].join('\n');
    const html = markdownToHtml(md);
    assert.ok(html.includes('<h4>四级标题</h4>'));
    assert.ok(html.includes('<hr>'));
    assert.ok(html.includes('<del>旧文字</del>'));
    assert.ok(html.includes('checked'));
    assert.ok(html.includes('<table>'));
    assert.ok(html.includes('style="text-align:right"'));
  });

  it('链接与图片查询串中的 & 不被双重转义，并拦截伪协议', () => {
    const md = [
      '[搜索](https://example.com/q?a=1&b=2)',
      '[坏链](javascript:alert(1))',
      '![图](https://example.com/a.png?w=800&h=600)',
      '![坏图](data:text/html;base64,AAAA)',
    ].join('\n\n');
    const html = markdownToHtml(md);
    assert.ok(html.includes('href="https://example.com/q?a=1&amp;b=2"'), html);
    assert.ok(!html.includes('&amp;amp;'), html);
    assert.ok(!html.includes('javascript:'), html);
    assert.ok(html.includes('src="https://example.com/a.png?w=800&amp;h=600"'), html);
    assert.ok(!html.includes('data:text/html'), html);
  });

  it('保护行内代码中的 Markdown 标记', () => {
    const html = markdownToHtml('用法 `**not bold**` 结束');
    assert.ok(html.includes('<code>**not bold**</code>'), html);
    assert.ok(!html.includes('<strong>'), html);
  });

  it('renderArticleBody 保留 chart 卡片计数', () => {
    const md = '# 标题\n\n```chart\n{"type":"bar","xAxis":["A"],"series":[{"data":[1]}]}\n```';
    const res = renderArticleBody(md, 'dark');
    assert.equal(res.chartCount, 1);
    assert.ok(res.html.includes('lp-chart'));
  });

  it('阅读时长估算至少为 1 分钟', () => {
    assert.equal(estimateReadingMinutes('短文'), 1);
    assert.ok(estimateReadingMinutes('字'.repeat(1200)) >= 3);
  });
});

describe('SSR 模板安全注入与 Meta 标签', () => {
  it('safeJsonScriptContent 与 safeJsonForScript 阻断 </script> 逃逸', () => {
    const evil = { x: '</script><script>alert(1)</script>' };
    assert.ok(!safeJsonScriptContent(evil).includes('</script>'));
    assert.ok(!safeJsonForScript(evil).includes('</script>'));
  });

  it('buildArticleHtml 输出 twitter:image、twitter:description 与阅读时长', () => {
    const html = buildArticleHtml({
      siteName: 'LongPost',
      platformJson: safeJsonScriptContent({ msg: '</script>' }),
      title: '测试文章',
      excerpt: '摘要文字',
      coverUrl: 'https://cdn.example.com/cover.png',
      fullUrl: 'https://example.com/a/ABC',
      authorName: '作者',
      publishedAt: '2026年12月26日',
      bodyHtml: '<p>正文</p>',
      assetBasePath: '',
      hasCharts: false,
      images: [],
      attachments: [],
      readCount: 10,
      commentCount: 2,
      likeCount: 5,
      bookmarkCount: 1,
      readingMinutes: 4,
    });
    assert.ok(html.includes('name="twitter:image"'));
    assert.ok(html.includes('name="twitter:description"'));
    assert.ok(html.includes('约 4 分钟阅读'));
    assert.ok(html.includes('id="__lp_platform__"'));
    assert.ok(!html.includes('</script><script>'));
  });
});
