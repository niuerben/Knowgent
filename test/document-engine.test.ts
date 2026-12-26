import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { documentInfo, documentSearch, documentRead, documentView, previewDocument } from '../src/adapters/document-engine.ts';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'knowgent-doc-engine-'));
  dirs.push(dir);
  return dir;
}

describe('document-engine (info, search, read, view, preview)', () => {
  it('inspects, searches, reads by row range, and previews Excel workbooks', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'grades.xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['姓名', '科目', '分数'],
      ['张三', '高等数学', 92],
      ['李四', '哈夫曼树专题', 88],
      ['王五', '线性代数', 95],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, '成绩表');
    XLSX.writeFile(wb, file);

    const info = await documentInfo(file) as { kind: string; sheets: Array<{ name: string; totalRows: number; headers: string[] }> };
    expect(info.kind).toBe('sheet');
    expect(info.sheets[0].name).toBe('成绩表');
    expect(info.sheets[0].totalRows).toBe(4);
    expect(info.sheets[0].headers).toEqual(['姓名', '科目', '分数']);

    const search = await documentSearch(file, '哈夫曼树') as { totalHits: number; hits: Array<{ sheet: string; row: number }> };
    expect(search.totalHits).toBe(1);
    expect(search.hits[0]).toMatchObject({ sheet: '成绩表', row: 3 });

    const read = await documentRead(file, { sheet: '成绩表', startRow: 2, endRow: 3 }) as { content: string };
    expect(read.content).toContain('张三');
    expect(read.content).toContain('哈夫曼树专题');
    expect(read.content).not.toContain('王五');

    const preview = await previewDocument(file) as { kind: string; sheets: Array<{ name: string; rows: string[][] }> };
    expect(preview.kind).toBe('sheet');
    expect(preview.sheets[0].rows[2][1]).toBe('哈夫曼树专题');
  });

  it('extracts slides, titles, body, and speaker notes from PPTX', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'lecture.pptx');
    const zip = new JSZip();
    zip.file('ppt/slides/slide1.xml', '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一章 树与二叉树</a:t></a:r></a:p><a:p><a:r><a:t>带权路径长度 WPL 定义</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
    zip.file('ppt/slides/slide2.xml', '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>哈夫曼树构造步骤</a:t></a:r></a:p><a:p><a:r><a:t>每次选取权值最小的两个节点合并</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
    zip.file('ppt/notesSlides/notesSlide2.xml', '<p:notes><a:p><a:r><a:t>提醒学生注意贪心选择性质</a:t></a:r></a:p></p:notes>');
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));

    const info = await documentInfo(file) as { kind: string; totalSlides: number; slides: Array<{ slide: number; title: string }> };
    expect(info.kind).toBe('pptx');
    expect(info.totalSlides).toBe(2);
    expect(info.slides[1].title).toBe('哈夫曼树构造步骤');

    const search = await documentSearch(file, '贪心选择') as { hits: Array<{ slide: number }> };
    expect(search.hits[0].slide).toBe(2);

    const read = await documentRead(file, { slides: '2' }) as { content: string };
    expect(read.content).toContain('[Slide 2/2] 哈夫曼树构造步骤');
    expect(read.content).toContain('提醒学生注意贪心选择性质');

    const preview = await previewDocument(file) as { kind: string; slides: Array<{ index: number; notes: string }> };
    expect(preview.kind).toBe('slides');
    expect(preview.slides[1].notes).toContain('贪心选择性质');
  });

  it('returns multimodal image content from documentView and line-numbered slices for text', async () => {
    const dir = await makeTempDir();
    const img = join(dir, 'diagram.png');
    await writeFile(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const viewed = await documentView(img);
    expect(viewed.image?.mimeType).toBe('image/png');
    expect(viewed.image?.data).toBeTruthy();

    const md = join(dir, 'notes.md');
    await writeFile(md, '# 标题一\n第一行\n## 标题二\n包含哈夫曼树\n第五行');
    const info = await documentInfo(md) as { totalLines: number; outline: Array<{ line: number; text: string }> };
    expect(info.totalLines).toBe(5);
    expect(info.outline.length).toBe(2);

    const search = await documentSearch(md, '哈夫曼树') as { hits: Array<{ line: number }> };
    expect(search.hits[0].line).toBe(4);

    const read = await documentRead(md, { startLine: 3, endLine: 4 }) as { content: string };
    expect(read.content).toContain('3: ## 标题二');
    expect(read.content).toContain('4: 包含哈夫曼树');
  });
});
