import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentSource, isOwnerDocumentInvocation, ownerDocumentInvocation, parseLocalOwnerDocumentPolicy, readLocalOwnerDocument } from '../src/core/local-owner-document.js';

const input = () => ({ policy: { binary: '/test/feishu-cli' }, appId: 'cli_bound', ownerOpenId: 'ou_owner',
  request: { doc: 'https://example.larkoffice.com/docx/Abc123456789', format: 'markdown' as const }, isCurrent: () => true });
function cli() {
  return vi.fn(async (_binary: string, args: string[]) => {
    if (args.includes('profile')) return { effective: { app_id: 'cli_bound' } };
    if (args.includes('/open-apis/authen/v1/user_info')) return { code: 0, data: { open_id: 'ou_owner' } };
    if (args.includes('/open-apis/wiki/v2/spaces/get_node')) return { code: 0, data: { node: { obj_type: 'docx', obj_token: 'Resolved12345' } } };
    return { code: 0, data: { document: { content: 'source text', revision_id: 133 } } };
  });
}
describe('host owner-only document reads', () => {
  it('accepts only explicit local policy and document sources', () => {
    expect(parseLocalOwnerDocumentPolicy({ binary: '/test/cli', profile: 'sun' })).toEqual({ binary: '/test/cli', profile: 'sun' });
    for (const value of [true, {}, { binary: 'cli' }, { binary: '/cli', env: {} }, { binary: '/cli', profile: '' }]) {
      expect(parseLocalOwnerDocumentPolicy(value)).toBeUndefined();
    }
    for (const source of ['https://feishu.cn.evil/docx/Abc123456789', 'file:///docx/Abc123456789', 'https://a.feishu.cn:4430/docx/Abc123456789', 'https://user@a.feishu.cn/docx/Abc123456789']) {
      expect(documentSource(source)).toBeUndefined();
    }
  });
  it('does not broaden the shortcut to writes, arbitrary arguments or limited reads', () => {
    expect(ownerDocumentInvocation(['docs', '+fetch', '--doc=Abc123456789', '--doc-format', 'markdown']))
      .toEqual({ doc: 'Abc123456789', format: 'markdown' });
    expect(ownerDocumentInvocation(['docs', '+update', '--doc', 'Abc123456789'])).toBeUndefined();
    for (const args of [
      ['docs', '+fetch', '--doc', 'Abc123456789', '--scope', 'section'],
      ['docs', '+fetch', '--doc', 'Abc123456789', '--dry-run'],
      ['docs', '+fetch', '--doc', 'Abc123456789', '--doc', 'Other1234567'],
      ['docs', '+fetch', '--doc', 'Abc123456789', '--output', '/tmp/content'],
      ['docs', '+fetch', '--doc', 'Abc123456789', '--jq', '.document'],
      ['docs', '+fetch', '--doc', 'Abc123456789', '--detail', 'with-ids'],
    ]) expect(ownerDocumentInvocation(args)).toEqual({ unsupported: true });
  });
  it('accepts only a well-formed read or a bare unsupported marker on the wire', () => {
    expect(isOwnerDocumentInvocation({ doc: 'Abc123456789', format: 'markdown' })).toBe(true);
    expect(isOwnerDocumentInvocation({ unsupported: true })).toBe(true);
    for (const value of [undefined, null, [], {}, { unsupported: true, doc: 'Abc123456789' },
      { doc: 'Abc123456789', format: 'pdf' }, { doc: 'short', format: 'xml' },
      { doc: 'Abc123456789', format: 'xml', scope: 'section' }]) {
      expect(isOwnerDocumentInvocation(value)).toBe(false);
    }
  });
  it('executes only forced-user read APIs and returns content, never credentials', async () => {
    const run = cli();
    expect(await readLocalOwnerDocument(input(), run)).toEqual({ document: { content: 'source text', revision_id: 133 } });
    const calls = run.mock.calls.map(([, args]) => args);
    expect(calls).toHaveLength(5);
    expect(calls[2]).toEqual(['--error-format', 'json', 'api', 'POST', '/open-apis/docs_ai/v1/documents/Abc123456789/fetch', '--as', 'user', '--expect-app-id', 'cli_bound', '--expect-user-open-id', 'ou_owner', '--data', '{"format":"markdown"}']);
    expect(calls.filter(args => args.includes('api')).every(args => args.includes('user'))).toBe(true);
  });
  it('resolves wiki nodes with the same user and pins the resulting document', async () => {
    const run = cli(), request = input();
    request.request.doc = 'https://example.feishu.cn/wiki/Wiki123456789';
    await readLocalOwnerDocument(request, run);
    expect(run.mock.calls[3][1]).toContain('/open-apis/docs_ai/v1/documents/Resolved12345/fetch');
  });
  it.each(['app', 'owner'])('refuses a different local %s before reading a document', async kind => {
    const run = cli();
    run.mockImplementation(async (_binary, args) => args.includes('profile')
      ? { effective: { app_id: kind === 'app' ? 'cli_other' : 'cli_bound' } } as any
      : { code: 0, data: { open_id: 'ou_other' } } as any);
    await expect(readLocalOwnerDocument(input(), run)).rejects.toThrow(`local_document_${kind}_mismatch`);
    expect(run.mock.calls.some(([, args]) => args.includes('POST'))).toBe(false);
  });
  it('withholds content when the host user switches during a read', async () => {
    const run = cli(), base = run.getMockImplementation()!;
    let read = false;
    run.mockImplementation(async (binary, args) => {
      if (args.includes('POST')) read = true;
      if (read && args.includes('/open-apis/authen/v1/user_info')) return { code: 0, data: { open_id: 'ou_other' } } as any;
      return base(binary, args);
    });
    await expect(readLocalOwnerDocument(input(), run)).rejects.toThrow('local_document_owner_mismatch');
  });
  it.each([1, 2, 3, 4, 5])('stops if authorization or session changes after async step %s', async step => {
    const run = cli(), base = run.getMockImplementation()!;
    let current = true, count = 0;
    run.mockImplementation(async (binary, args) => { const result = await base(binary, args); if (++count === step) current = false; return result; });
    await expect(readLocalOwnerDocument({ ...input(), isCurrent: () => current }, run)).rejects.toThrow('local_document_context_changed');
    expect(run).toHaveBeenCalledTimes(step);
  });
  it('withholds content when the turn rotates as final identity verification settles', async () => {
    const run = cli(), base = run.getMockImplementation()!;
    let current = true, userChecks = 0;
    run.mockImplementation(async (binary, args) => {
      if (args.includes('/open-apis/authen/v1/user_info')) userChecks++;
      return base(binary, args);
    });
    await expect(readLocalOwnerDocument({ ...input(), isCurrent: () => {
      if (userChecks === 2) queueMicrotask(() => { current = false; });
      return current;
    } }, run)).rejects.toThrow('local_document_context_changed');
  });
  it.each([['identity_app_mismatch', 'app_mismatch'], ['identity_user_mismatch', 'owner_mismatch'],
    ['identity_user_unverified', 'identity_invalid']])('preserves the controlled CLI diagnosis %s', async (prefix, reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-document-cli-'));
    const binary = join(dir, 'cli');
    try {
      const envelope = JSON.stringify({ error: { kind: 'auth', exit_code: 3, message: `${prefix}: private upstream detail` } });
      writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '${envelope}' >&2\nexit 3\n`, { mode: 0o700 });
      await expect(readLocalOwnerDocument({ ...input(), policy: { binary } }))
        .rejects.toMatchObject({ code: `local_document_${reason}`, message: `local_document_${reason}` });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.each([[99991672, 'app_scope_missing'], [99991679, 'user_scope_missing'], [3380004, 'resource_forbidden'], [99991663, 'token_invalid'], [99991668, 'identity_invalid']])(
    'reports API %s distinctly without retrying or asking for OAuth', async (code, reason) => {
      const run = cli(), base = run.getMockImplementation()!;
      run.mockImplementation(async (binary, args) => args.includes('POST') ? { code, msg: 'sensitive upstream text' } as any : base(binary, args));
      await expect(readLocalOwnerDocument(input(), run)).rejects.toMatchObject({ code: `local_document_${reason}`, apiCode: code });
      expect(run).toHaveBeenCalledTimes(3);
    });
});
