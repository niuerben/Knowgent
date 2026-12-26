import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeachingBackend } from '../src/application/backend.ts';
import { startBackendServer } from '../src/web/server.ts';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'knowgent-perm-test-'));
  dirs.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const app = new TeachingBackend(join(root, 'data'));
  cleanups.push(() => app.dispose());
  const created = await app.execute({ type: 'teaching.create', title: '测试课程', workspace }) as { ok: true; data: { session: { id: string; courseId: string } } };
  return { root, workspace, app, session: created.data.session };
}

describe('3-tier permission modes and attachment upload', () => {
  it('enforces strict, auto (default), and turbo modes while always blocking sensitive internal files', async () => {
    const { root, workspace, app, session } = await setup();
    await writeFile(join(workspace, 'notes.md'), '# Notes');
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'outside-content');
    await app.execute({ type: 'settings.update', expectedRevision: 0, patch: {}, apiKey: 'SECRET_KEY' });
    const authFile = join(root, 'data', 'pi', 'auth.json');

    // Default mode is auto: workspace readable & listable, outside blocked
    const autoRead = await app.query({ type: 'file.read', sessionId: session.id, path: 'notes.md' }) as { ok: boolean; data?: { text: string } };
    expect(autoRead.ok).toBe(true);
    expect(autoRead.data?.text).toBe('# Notes');
    const listed = await app.files.list(session.id);
    expect(listed.mode).toBe('auto');
    expect(listed.entries.some((e) => e.name === 'notes.md')).toBe(true);
    expect(await app.query({ type: 'file.read', sessionId: session.id, path: outside })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });

    // Strict mode blocks ungranted workspace files
    await app.execute({ type: 'settings.update', expectedRevision: 1, patch: { permissionMode: 'strict' } });
    expect(await app.query({ type: 'file.read', sessionId: session.id, path: 'notes.md' })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });

    // Turbo mode allows outside files, but still blocks auth.json
    await app.execute({ type: 'settings.update', expectedRevision: 2, patch: { permissionMode: 'turbo' } });
    const turboRead = await app.query({ type: 'file.read', sessionId: session.id, path: outside }) as { ok: boolean; data?: { text: string } };
    expect(turboRead.ok).toBe(true);
    expect(turboRead.data?.text).toBe('outside-content');
    expect(await app.query({ type: 'file.read', sessionId: session.id, path: authFile })).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
  });

  it('uploads attachments via POST /api/attachments and auto-grants session read and preview access', async () => {
    const { root, workspace } = await setup();
    const backend = new TeachingBackend(join(root, 'data2'));
    const server = await startBackendServer(backend, { requireToken: false });
    cleanups.push(() => server.close());
    const created = await backend.execute({ type: 'teaching.create', title: '上传测试', workspace }) as { ok: true; data: { session: { id: string; courseId: string } } };
    const { id: sessionId, courseId } = created.data.session;

    // Even in strict mode, uploaded attachments are immediately readable & previewable
    await backend.execute({ type: 'settings.update', expectedRevision: 0, patch: { permissionMode: 'strict' } });

    const res = await fetch(`${server.url}/api/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        files: [
          { name: 'chapter1.md', mime: 'text/markdown', base64: Buffer.from('Hello Attachment', 'utf8').toString('base64') },
          { name: 'shot.png', mime: 'image/png', base64: Buffer.from([137, 80, 78, 71]).toString('base64') },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { files: Array<{ path: string; name: string; isImage: boolean }> } };
    expect(body.ok).toBe(true);
    expect(body.data.files).toHaveLength(2);
    expect(body.data.files[0].isImage).toBe(false);
    expect(body.data.files[1].isImage).toBe(true);

    const read = await backend.query({ type: 'file.read', sessionId, path: body.data.files[0].path }) as { ok: boolean; data?: { text: string } };
    expect(read.ok).toBe(true);
    expect(read.data?.text).toBe('Hello Attachment');

    const preview = await backend.query({ type: 'file.preview', courseId, path: body.data.files[1].path }) as { ok: boolean; data?: { mime: string } };
    expect(preview.ok).toBe(true);
    expect(preview.data?.mime).toBe('image/png');
  });
});
