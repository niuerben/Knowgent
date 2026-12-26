import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { ApplicationError } from '../application/errors.ts';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.html', '.css', '.yaml', '.yml', '.xml', '.toml', '.ini', '.sql',
  '.c', '.cpp', '.h', '.hpp', '.java', '.rs', '.go', '.sh', '.ps1', '.log',
]);
const SHEET_EXTS = new Set(['.xlsx', '.xls', '.ods', '.csv']);

export type DocumentKind = 'pdf' | 'docx' | 'sheet' | 'pptx' | 'image' | 'text';

export function detectDocumentKind(filePath: string): DocumentKind | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (SHEET_EXTS.has(ext)) return 'sheet';
  if (ext === '.pptx') return 'pptx';
  if (IMAGE_MIME[ext]) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  return null;
}

interface ParsedPdf {
  kind: 'pdf';
  pages: string[];
  outline: Array<{ title: string; page?: number }>;
}
interface ParsedDocx {
  kind: 'docx';
  paragraphs: string[];
  headings: Array<{ index: number; text: string }>;
  html: string;
}
interface SheetMerge {
  sr: number;
  sc: number;
  er: number;
  ec: number;
}
interface ParsedSheetData {
  name: string;
  rows: string[][];
  merges: SheetMerge[];
  colWidths: number[];
}
interface ParsedSheet {
  kind: 'sheet';
  sheets: ParsedSheetData[];
}
export interface SlideItem {
  index: number;
  title: string;
  body: string;
  notes: string;
}
interface ParsedPptx {
  kind: 'pptx';
  slides: SlideItem[];
}
interface ParsedText {
  kind: 'text';
  lines: string[];
  headings: Array<{ line: number; text: string }>;
}
interface ParsedImage {
  kind: 'image';
  mime: string;
  size: number;
}
type ParsedDocument = ParsedPdf | ParsedDocx | ParsedSheet | ParsedPptx | ParsedText | ParsedImage;

interface CacheEntry {
  key: string;
  doc: ParsedDocument;
}
const cache = new Map<string, CacheEntry>();
const MAX_CACHE = 24;

function getCached(file: string, key: string): ParsedDocument | undefined {
  const hit = cache.get(file);
  if (hit && hit.key === key) {
    cache.delete(file);
    cache.set(file, hit);
    return hit.doc;
  }
  return undefined;
}
function setCached(file: string, key: string, doc: ParsedDocument): void {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(file, { key, doc });
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractXmlTextRuns(xml: string): string[] {
  const paragraphs: string[] = [];
  const pMatches = xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g);
  for (const pm of pMatches) {
    const runs: string[] = [];
    for (const tm of pm[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
      runs.push(decodeXmlEntities(tm[1]));
    }
    const line = runs.join('').trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs;
}

async function parsePdf(buf: Buffer): Promise<ParsedPdf> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  let pages: string[] = [];
  try {
    const result = await parser.getText();
    pages = result.pages.map((p) => p.text ?? '');
  } finally {
    await parser.destroy();
  }
  const outline: Array<{ title: string; page?: number }> = [];
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, disableFontFace: true }).promise;
    try {
      const rawOutline = await doc.getOutline();
      const flatten = async (items: typeof rawOutline, depth = 0) => {
        if (!items) return;
        for (const item of items) {
          if (outline.length >= 60) return;
          let page: number | undefined;
          try {
            const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
            if (Array.isArray(dest) && dest[0]) {
              const idx = await doc.getPageIndex(dest[0] as never);
              page = idx + 1;
            }
          } catch { /* ignore unresolvable outline dest */ }
          outline.push({ title: `${'  '.repeat(Math.min(depth, 3))}${item.title}`, ...(page ? { page } : {}) });
          if (item.items?.length) await flatten(item.items, depth + 1);
        }
      };
      await flatten(rawOutline);
    } finally {
      await doc.destroy();
    }
  } catch { /* outline extraction is best-effort */ }
  return { kind: 'pdf', pages, outline };
}

async function parseDocx(buf: Buffer): Promise<ParsedDocx> {
  const mammoth = await import('mammoth');
  const [rawRes, htmlRes] = await Promise.all([
    mammoth.extractRawText({ buffer: buf }),
    mammoth.convertToHtml({ buffer: buf }),
  ]);
  const paragraphs = rawRes.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const headings: Array<{ index: number; text: string }> = [];
  const headingMatches = htmlRes.value.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi);
  for (const m of headingMatches) {
    const text = decodeXmlEntities(m[2].replace(/<[^>]+>/g, '')).trim();
    if (!text) continue;
    const idx = paragraphs.findIndex((p) => p === text || p.includes(text));
    headings.push({ index: idx >= 0 ? idx + 1 : headings.length + 1, text });
    if (headings.length >= 60) break;
  }
  return { kind: 'docx', paragraphs, headings, html: htmlRes.value };
}

async function parseSheet(buf: Buffer, ext: string): Promise<ParsedSheet> {
  const XLSX = await import('xlsx');
  const wb = ext === '.csv'
    ? XLSX.read(buf.toString('utf8'), { type: 'string' })
    : XLSX.read(buf, { type: 'buffer' });
  const sheets: ParsedSheetData[] = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
    const rows = aoa.map((row) => Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : []);
    const merges: SheetMerge[] = (ws['!merges'] ?? []).map((m) => ({
      sr: m.s.r, sc: m.s.c, er: m.e.r, ec: m.e.c,
    }));
    const colWidths: number[] = (ws['!cols'] ?? []).map((c) => {
      if (!c) return 0;
      if (typeof c.wpx === 'number') return Math.max(48, Math.min(360, Math.round(c.wpx)));
      if (typeof c.wch === 'number') return Math.max(48, Math.min(360, Math.round(c.wch * 8.5 + 16)));
      return 0;
    });
    return { name, rows, merges, colWidths };
  });
  return { kind: 'sheet', sheets };
}

async function parsePptx(buf: Buffer): Promise<ParsedPptx> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buf);
  const slideEntries = Object.keys(zip.files)
    .map((name) => ({ name, m: name.match(/^ppt\/slides\/slide(\d+)\.xml$/i) }))
    .filter((x): x is { name: string; m: RegExpMatchArray } => Boolean(x.m))
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]));

  const slides: SlideItem[] = [];
  for (const entry of slideEntries) {
    const num = Number(entry.m[1]);
    const xml = await zip.files[entry.name].async('string');
    const paras = extractXmlTextRuns(xml);
    const title = paras[0] ?? `Slide ${num}`;
    const body = paras.slice(1).join('\n');
    let notes = '';
    const noteFile = zip.files[`ppt/notesSlides/notesSlide${num}.xml`];
    if (noteFile) {
      const noteXml = await noteFile.async('string');
      notes = extractXmlTextRuns(noteXml).filter((l) => !/^\d+$/.test(l)).join('\n');
    }
    slides.push({ index: num, title, body, notes });
  }
  return { kind: 'pptx', slides };
}

async function loadDocument(file: string): Promise<{ doc: ParsedDocument; size: number }> {
  const st = await stat(file);
  if (!st.isFile() || st.size > MAX_FILE_BYTES) {
    throw new ApplicationError('NOT_SUPPORTED', '仅支持 20MB 以内的单个普通文件。');
  }
  const kind = detectDocumentKind(file);
  if (!kind) {
    throw new ApplicationError('NOT_SUPPORTED', `暂不支持解析此文件类型：${extname(file) || basename(file)}`);
  }
  const key = `${st.mtimeMs}:${st.size}`;
  const cached = getCached(file, key);
  if (cached) return { doc: cached, size: st.size };

  let doc: ParsedDocument;
  if (kind === 'image') {
    doc = { kind: 'image', mime: IMAGE_MIME[extname(file).toLowerCase()], size: st.size };
  } else {
    const buf = await readFile(file);
    if (kind === 'pdf') doc = await parsePdf(buf);
    else if (kind === 'docx') doc = await parseDocx(buf);
    else if (kind === 'sheet') doc = await parseSheet(buf, extname(file).toLowerCase());
    else if (kind === 'pptx') doc = await parsePptx(buf);
    else {
      if (buf.includes(0)) throw new ApplicationError('NOT_SUPPORTED', '检测到二进制数据，无法按文本读取。');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      const lines = text.split(/\r?\n/);
      const headings: Array<{ line: number; text: string }> = [];
      for (let i = 0; i < lines.length && headings.length < 50; i++) {
        const t = lines[i].trim();
        if (/^#{1,6}\s+/.test(t) || /^(export\s+)?(async\s+)?(function|class|interface|type|def)\s+\w+/.test(t)) {
          headings.push({ line: i + 1, text: t.slice(0, 120) });
        }
      }
      doc = { kind: 'text', lines, headings };
    }
  }
  setCached(file, key, doc);
  return { doc, size: st.size };
}

function parseIndices(spec: string | undefined, total: number, defaultCount: number, maxCount: number): number[] {
  if (!total) return [];
  if (!spec || !spec.trim()) {
    return Array.from({ length: Math.min(total, defaultCount) }, (_, i) => i + 1);
  }
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Math.max(1, Math.min(total, Number(range[1])));
      const b = Math.max(1, Math.min(total, Number(range[2])));
      for (let i = Math.min(a, b); i <= Math.max(a, b) && out.size < maxCount; i++) out.add(i);
    } else if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 1 && n <= total && out.size < maxCount) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function makeSnippet(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return text.slice(0, 160);
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + query.length + 100);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}

export async function documentInfo(file: string): Promise<Record<string, unknown>> {
  const { doc, size } = await loadDocument(file);
  const base = { path: file, name: basename(file), kind: doc.kind, size };
  switch (doc.kind) {
    case 'pdf': {
      const hasText = doc.pages.some((p) => p.trim().length > 0);
      return { ...base, totalPages: doc.pages.length, hasExtractableText: hasText, outline: doc.outline };
    }
    case 'docx':
      return { ...base, totalParagraphs: doc.paragraphs.length, headings: doc.headings };
    case 'sheet':
      return {
        ...base,
        sheets: doc.sheets.map((s) => ({
          name: s.name,
          totalRows: s.rows.length,
          totalCols: s.rows.reduce((m, r) => Math.max(m, r.length), 0),
          headers: (s.rows[0] ?? []).slice(0, 20),
        })),
      };
    case 'pptx':
      return {
        ...base,
        totalSlides: doc.slides.length,
        slides: doc.slides.map((s) => ({ slide: s.index, title: s.title.slice(0, 100) })),
      };
    case 'image':
      return { ...base, mime: doc.mime, hint: '图片文件请使用 document_view 查看图像内容。' };
    case 'text':
      return { ...base, totalLines: doc.lines.length, outline: doc.headings };
  }
}

export async function documentSearch(file: string, query: string, maxHits = 20): Promise<Record<string, unknown>> {
  const q = query.trim();
  if (!q) throw new ApplicationError('INVALID_INPUT', '检索关键词不能为空。');
  const limit = Math.max(1, Math.min(50, maxHits));
  const { doc } = await loadDocument(file);
  const needle = q.toLowerCase();
  const hits: Array<Record<string, unknown>> = [];

  switch (doc.kind) {
    case 'pdf':
      for (let i = 0; i < doc.pages.length && hits.length < limit; i++) {
        if (doc.pages[i].toLowerCase().includes(needle)) {
          hits.push({ page: i + 1, snippet: makeSnippet(doc.pages[i], q) });
        }
      }
      break;
    case 'docx':
      for (let i = 0; i < doc.paragraphs.length && hits.length < limit; i++) {
        if (doc.paragraphs[i].toLowerCase().includes(needle)) {
          hits.push({ paragraph: i + 1, snippet: makeSnippet(doc.paragraphs[i], q) });
        }
      }
      break;
    case 'sheet':
      for (const s of doc.sheets) {
        for (let r = 0; r < s.rows.length && hits.length < limit; r++) {
          const line = s.rows[r].join(' | ');
          if (line.toLowerCase().includes(needle)) {
            hits.push({ sheet: s.name, row: r + 1, snippet: makeSnippet(line, q) });
          }
        }
      }
      break;
    case 'pptx':
      for (const s of doc.slides) {
        if (hits.length >= limit) break;
        const combined = `${s.title}\n${s.body}\n${s.notes}`;
        if (combined.toLowerCase().includes(needle)) {
          hits.push({ slide: s.index, title: s.title, snippet: makeSnippet(combined, q) });
        }
      }
      break;
    case 'text':
      for (let i = 0; i < doc.lines.length && hits.length < limit; i++) {
        if (doc.lines[i].toLowerCase().includes(needle)) {
          hits.push({ line: i + 1, snippet: makeSnippet(doc.lines[i], q) });
        }
      }
      break;
    case 'image':
      return { path: file, kind: 'image', query: q, hits: [], note: '图片文件不支持文本检索，请使用 document_view 直接查看。' };
  }
  return { path: file, kind: doc.kind, query: q, totalHits: hits.length, hits };
}

export interface DocumentReadOptions {
  pages?: string;
  slides?: string;
  sheet?: string;
  startRow?: number;
  endRow?: number;
  startLine?: number;
  endLine?: number;
  startParagraph?: number;
  endParagraph?: number;
}

function rowsToMarkdownTable(rows: string[][], startRowIndex: number): string {
  if (!rows.length) return '（空表）';
  const colCount = Math.min(20, rows.reduce((m, r) => Math.max(m, r.length), 0));
  if (!colCount) return '（空表）';
  const esc = (v: string) => v.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120);
  const lines: string[] = [];
  const header = Array.from({ length: colCount }, (_, c) => esc(rows[0][c] ?? '') || `Col${c + 1}`);
  lines.push(`| 行号 | ${header.join(' | ')} |`);
  lines.push(`| --- | ${header.map(() => '---').join(' | ')} |`);
  for (let i = 1; i < rows.length; i++) {
    const cells = Array.from({ length: colCount }, (_, c) => esc(rows[i][c] ?? ''));
    lines.push(`| ${startRowIndex + i} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

export async function documentRead(file: string, opts: DocumentReadOptions = {}): Promise<Record<string, unknown>> {
  const { doc } = await loadDocument(file);
  switch (doc.kind) {
    case 'pdf': {
      const indices = parseIndices(opts.pages, doc.pages.length, 5, 15);
      const chunks = indices.map((p) => `[Page ${p}/${doc.pages.length}]\n${doc.pages[p - 1] ?? ''}`);
      const content = chunks.join('\n\n').slice(0, 80000);
      return { path: file, kind: 'pdf', totalPages: doc.pages.length, pages: indices, content: content.trim() ? content : '（所选页面无提取正文，可能是扫描页，可尝试 document_view）' };
    }
    case 'docx': {
      const start = Math.max(1, opts.startParagraph ?? 1);
      const end = Math.min(doc.paragraphs.length, opts.endParagraph ?? start + 119, start + 249);
      const slice = doc.paragraphs.slice(start - 1, end).map((p, i) => `[P${start + i}] ${p}`).join('\n');
      return { path: file, kind: 'docx', totalParagraphs: doc.paragraphs.length, range: `${start}-${end}`, content: slice.slice(0, 80000) };
    }
    case 'sheet': {
      const target = opts.sheet ? doc.sheets.find((s) => s.name === opts.sheet) : doc.sheets[0];
      if (!target) throw new ApplicationError('NOT_FOUND', `未找到工作表：${opts.sheet}`);
      const start = Math.max(1, opts.startRow ?? 1);
      const end = Math.min(target.rows.length, opts.endRow ?? start + 99, start + 199);
      const headerRow = target.rows[0] ?? [];
      const bodyRows = start === 1 ? target.rows.slice(0, end) : [headerRow, ...target.rows.slice(start - 1, end)];
      return {
        path: file,
        kind: 'sheet',
        sheet: target.name,
        totalRows: target.rows.length,
        range: `${start}-${end}`,
        content: rowsToMarkdownTable(bodyRows, start === 1 ? 1 : start - 1).slice(0, 80000),
      };
    }
    case 'pptx': {
      const indices = parseIndices(opts.slides ?? opts.pages, doc.slides.length, 10, 25);
      const chunks = indices.map((n) => {
        const s = doc.slides.find((x) => x.index === n);
        if (!s) return '';
        return `[Slide ${s.index}/${doc.slides.length}] ${s.title}${s.body ? `\n${s.body}` : ''}${s.notes ? `\n[备注] ${s.notes}` : ''}`;
      }).filter(Boolean);
      return { path: file, kind: 'pptx', totalSlides: doc.slides.length, slides: indices, content: chunks.join('\n\n').slice(0, 80000) };
    }
    case 'text': {
      const start = Math.max(1, opts.startLine ?? 1);
      const end = Math.min(doc.lines.length, opts.endLine ?? start + 299, start + 499);
      const content = doc.lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
      return { path: file, kind: 'text', totalLines: doc.lines.length, range: `${start}-${end}`, content: content.slice(0, 80000) };
    }
    case 'image':
      return { path: file, kind: 'image', hint: '图片请使用 document_view 直接查看视觉内容。' };
  }
}

export async function documentView(file: string, opts: { page?: number; slide?: number } = {}): Promise<{ text: string; image?: { data: string; mimeType: string } }> {
  const { doc } = await loadDocument(file);
  if (doc.kind === 'image') {
    const buf = await readFile(file);
    return {
      text: JSON.stringify({ path: file, kind: 'image', mimeType: doc.mime, size: doc.size }),
      image: { data: buf.toString('base64'), mimeType: doc.mime },
    };
  }
  if (doc.kind === 'pdf') {
    const page = Math.max(1, Math.min(doc.pages.length || 1, opts.page ?? 1));
    const pageText = doc.pages[page - 1] ?? '';
    return {
      text: JSON.stringify({
        path: file,
        kind: 'pdf',
        page,
        totalPages: doc.pages.length,
        note: '当前本地无原生 PDF 栅格渲染依赖，已返回该页完整文本内容；如需查看扫描图请截图后直接粘贴。',
        content: pageText.slice(0, 30000),
      }),
    };
  }
  if (doc.kind === 'pptx') {
    const slideNum = Math.max(1, Math.min(doc.slides.length || 1, opts.slide ?? opts.page ?? 1));
    const s = doc.slides.find((x) => x.index === slideNum) ?? doc.slides[0];
    return {
      text: JSON.stringify({ path: file, kind: 'pptx', slide: s?.index ?? slideNum, totalSlides: doc.slides.length, title: s?.title, body: s?.body, notes: s?.notes }),
    };
  }
  const read = await documentRead(file);
  return { text: JSON.stringify(read) };
}

export async function previewDocument(file: string): Promise<Record<string, unknown>> {
  const st = await stat(file);
  if (!st.isFile() || st.size > MAX_FILE_BYTES) {
    throw new ApplicationError('NOT_SUPPORTED', '文件过大或不是普通文件。');
  }
  const kind = detectDocumentKind(file);
  if (!kind) throw new ApplicationError('NOT_SUPPORTED', '此类型暂不支持预览。');
  const ext = extname(file).toLowerCase();

  if (kind === 'image') {
    return { path: file, kind: 'image', mime: IMAGE_MIME[ext], base64: (await readFile(file)).toString('base64') };
  }
  if (kind === 'pdf') {
    return { path: file, kind: 'pdf', mime: 'application/pdf', base64: (await readFile(file)).toString('base64') };
  }
  if (kind === 'text') {
    return { path: file, kind: 'text', mime: 'text/plain', base64: (await readFile(file)).toString('base64') };
  }
  if (kind === 'docx') {
    return { path: file, kind: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: (await readFile(file)).toString('base64') };
  }
  const { doc } = await loadDocument(file);
  if (doc.kind === 'sheet') {
    return {
      path: file,
      kind: 'sheet',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sheets: doc.sheets.map((s) => ({
        name: s.name,
        totalRows: s.rows.length,
        rows: s.rows.slice(0, 500).map((r) => r.slice(0, 50)),
        merges: s.merges.filter((m) => m.sr < 500 && m.sc < 50),
        colWidths: s.colWidths.slice(0, 50),
      })),
    };
  }
  if (doc.kind === 'pptx') {
    return {
      path: file,
      kind: 'slides',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      base64: (await readFile(file)).toString('base64'),
      slides: doc.slides,
    };
  }
  throw new ApplicationError('NOT_SUPPORTED', '此类型暂不支持预览。');
}
