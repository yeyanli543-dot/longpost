/**
 * Markdown → .docx（Word）。
 *
 * 升级要点（v3.9.0）：
 *   · 补齐 docProps/core.xml 在 [Content_Types].xml 与 _rels/.rels 中的标准注册，消除 Word 警告；
 *   · 支持 GFM 表格（<w:tbl> 带边框与加粗表头行）；
 *   · 支持 ~~删除线~~（<w:strike/>）与 [文字](链接) 清晰保留链接地址；
 *   · 无序/有序列表显式输出项目符号与序号，不依赖额外 numbering.xml 也能正确显示；
 *   · 标题 1..6 映射 outlineLvl，Word 可直接生成自动目录。
 */
'use strict';

const { zipStore } = require('./zip.js');

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 行内解析：**粗**、*斜*、~~删除~~、`代码`、[文字](链接) */
function inlineRuns(text) {
  const runs = [];
  const pattern = /(\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) runs.push(plainRun(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('**')) {
      runs.push(styledRun(token.slice(2, -2), { bold: true }));
    } else if (token.startsWith('~~')) {
      runs.push(styledRun(token.slice(2, -2), { strike: true }));
    } else if (token.charAt(0) === '`') {
      runs.push(codeRun(token.slice(1, -1)));
    } else if (token.charAt(0) === '[') {
      const m = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (m) {
        runs.push(styledRun(m[1], { color: '1D4ED8' }));
        if (/^https?:/i.test(m[2])) {
          runs.push(styledRun(' (' + m[2] + ')', { color: '6B7280' }));
        }
      } else {
        runs.push(plainRun(token));
      }
    } else {
      runs.push(styledRun(token.slice(1, -1), { italic: true }));
    }
    last = match.index + token.length;
  }
  if (last < text.length) runs.push(plainRun(text.slice(last)));
  return runs.length ? runs.join('') : plainRun('');
}

function plainRun(text) {
  return '<w:r><w:t xml:space="preserve">' + escapeXml(text) + '</w:t></w:r>';
}

function styledRun(text, options) {
  const opts = options || {};
  const props =
    (opts.bold ? '<w:b/>' : '') +
    (opts.italic ? '<w:i/>' : '') +
    (opts.strike ? '<w:strike/>' : '') +
    (opts.color ? '<w:color w:val="' + opts.color + '"/>' : '');
  return '<w:r>' + (props ? '<w:rPr>' + props + '</w:rPr>' : '') + '<w:t xml:space="preserve">' + escapeXml(text) + '</w:t></w:r>';
}

function codeRun(text) {
  return (
    '<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:shd w:val="clear" w:fill="F1F3F4"/></w:rPr>' +
    '<w:t xml:space="preserve">' + escapeXml(text) + '</w:t></w:r>'
  );
}

function paragraph(content, styleId) {
  const pPr = styleId ? '<w:pPr><w:pStyle w:val="' + styleId + '"/></w:pPr>' : '';
  return '<w:p>' + pPr + content + '</w:p>';
}

function splitTableRow(line) {
  const trimmed = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function buildTableXml(headerCells, bodyRows) {
  const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length), 1);
  const colWidth = Math.floor(9026 / colCount);
  const tblPr =
    '<w:tblPr>' +
    '<w:tblW w:w="9026" w:type="dxa"/>' +
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '</w:tblBorders></w:tblPr>';
  const tblGrid = '<w:tblGrid>' + Array.from({ length: colCount }, () => '<w:gridCol w:w="' + colWidth + '"/>').join('') + '</w:tblGrid>';
  const renderCell = (text, isHeader) =>
    '<w:tc><w:tcPr><w:tcW w:w="' + colWidth + '" w:type="dxa"/>' +
    (isHeader ? '<w:shd w:val="clear" w:fill="F1F5F9"/>' : '') +
    '</w:tcPr><w:p>' + (isHeader ? styledRun(text, { bold: true }) : inlineRuns(text)) + '</w:p></w:tc>';

  const headerXml = '<w:tr>' + Array.from({ length: colCount }, (_, i) => renderCell(headerCells[i] || '', true)).join('') + '</w:tr>';
  const rowsXml = bodyRows
    .map((row) => '<w:tr>' + Array.from({ length: colCount }, (_, i) => renderCell(row[i] || '', false)).join('') + '</w:tr>')
    .join('');

  return '<w:tbl>' + tblPr + tblGrid + headerXml + rowsXml + '</w:tbl>';
}

/**
 * @param {string} markdown
 * @returns {{ xml: string, title: string }}
 */
function markdownToDocumentXml(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeBuffer = [];
  let firstHeading = '';
  let orderedCounter = 0;

  const flushCode = () => {
    if (codeBuffer.length === 0) return;
    for (const codeLine of codeBuffer) {
      out.push(
        '<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr>' +
          '<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>' +
          '<w:t xml:space="preserve">' + escapeXml(codeLine || ' ') + '</w:t></w:r></w:p>',
      );
    }
    codeBuffer = [];
  };

  const bt = String.fromCharCode(96);
  const fence = new RegExp('^' + bt + bt + bt);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, '');

    if (fence.test(line)) {
      orderedCounter = 0;
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuffer.push(raw);
      continue;
    }
    if (line.trim() === '') {
      orderedCounter = 0;
      continue;
    }

    // GFM 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      orderedCounter = 0;
      const headerCells = splitTableRow(line);
      const bodyRows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1;
      out.push(buildTableXml(headerCells, bodyRows));
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      orderedCounter = 0;
      const level = Math.min(heading[1].length, 6);
      const text = heading[2].trim();
      if (!firstHeading && level === 1) firstHeading = text;
      out.push(paragraph(inlineRuns(text), 'Heading' + level));
      continue;
    }

    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      orderedCounter = 0;
      out.push(paragraph(inlineRuns(quote[1]), 'Quote'));
      continue;
    }

    const task = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/);
    if (task) {
      orderedCounter = 0;
      const mark = task[1].toLowerCase() === 'x' ? '[x] ' : '[ ] ';
      out.push(paragraph(inlineRuns(mark + task[2]), 'ListBullet'));
      continue;
    }

    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      orderedCounter = 0;
      out.push(paragraph(plainRun('• ') + inlineRuns(bullet[1]), 'ListBullet'));
      continue;
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      orderedCounter += 1;
      out.push(paragraph(plainRun(orderedCounter + '. ') + inlineRuns(ordered[1]), 'ListNumber'));
      continue;
    }

    orderedCounter = 0;

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="DADCE0"/></w:pBdr></w:pPr></w:p>');
      continue;
    }

    out.push(paragraph(inlineRuns(line), null));
  }
  if (inCode) flushCode();

  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' + out.join('') +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>' +
    '</w:body></w:document>';

  return { xml: xml, title: firstHeading };
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '</Types>';

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  '</Relationships>';

const DOC_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

function headingStyle(id, name, size, opts) {
  const options = opts || {};
  return (
    '<w:style w:type="paragraph" w:styleId="' + id + '">' +
    '<w:name w:val="' + name + '"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
    '<w:pPr><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="' + (options.level || 0) + '"/></w:pPr>' +
    '<w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="黑体" w:hAnsi="Calibri"/><w:b/>' +
    '<w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/></w:rPr></w:style>'
  );
}

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:docDefaults><w:rPrDefault><w:rPr>' +
  '<w:rFonts w:ascii="Calibri" w:eastAsia="宋体" w:hAnsi="Calibri" w:cs="Calibri"/>' +
  '<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/>' +
  '</w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  headingStyle('Heading1', 'heading 1', 44, { level: 0 }) +
  headingStyle('Heading2', 'heading 2', 36, { level: 1 }) +
  headingStyle('Heading3', 'heading 3', 30, { level: 2 }) +
  headingStyle('Heading4', 'heading 4', 26, { level: 3 }) +
  headingStyle('Heading5', 'heading 5', 24, { level: 4 }) +
  headingStyle('Heading6', 'heading 6', 22, { level: 5 }) +
  '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:ind w:left="567"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="DADCE0"/></w:pBdr></w:pPr>' +
  '<w:rPr><w:i/><w:color w:val="5F6368"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:ind w:left="567" w:hanging="284"/></w:pPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:ind w:left="567" w:hanging="284"/></w:pPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:shd w:val="clear" w:fill="F8F9FA"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>' +
  '</w:styles>';

/**
 * @param {{ title?: string, markdown: string }} input
 * @returns {Buffer}
 */
function buildDocx(input) {
  const data = input || {};
  const parsed = markdownToDocumentXml(data.markdown || '');
  const finalTitle = String(data.title || parsed.title || '未命名').trim();

  const coreProps =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:title>' + escapeXml(finalTitle) + '</dc:title><dc:creator>LongPost</dc:creator>' +
    '</cp:coreProperties>';

  return zipStore([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'docProps/core.xml', data: coreProps },
    { name: 'word/document.xml', data: parsed.xml },
    { name: 'word/styles.xml', data: STYLES },
    { name: 'word/_rels/document.xml.rels', data: DOC_RELS },
  ]);
}

module.exports = { buildDocx, markdownToDocumentXml, escapeXml };
