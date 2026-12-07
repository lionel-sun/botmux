import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface LocalOwnerDocumentPolicy { binary: string; profile?: string }
export interface OwnerDocumentRequest { doc: string; format: 'xml' | 'markdown' }

export function localOwnerDocumentHint(locale?: string): string {
  return locale === 'en'
    ? 'For an owner-requested source document, use lark-cli docs +fetch --doc <source URL> --doc-format markdown --as user. If the host has explicitly enabled owner document reads, this read alone reuses its verified same-app owner login and returns content, not credentials. This does not grant guests access to the owner account. A local_document_* failure is not a request to repeat Botmux OAuth; report its exact code. '
    : '本人发起的来源文档读取使用 lark-cli docs +fetch --doc <来源URL> --doc-format markdown --as user。宿主显式开启本人文档读取时，仅该只读调用复用已核验的同应用本人登录，只返回正文，不返回凭据；访客不因此获得本人权限。local_document_* 错误不是重复申请 Botmux OAuth 的指令，应报告具体错误码。';
}

export function parseLocalOwnerDocumentPolicy(value: unknown): LocalOwnerDocumentPolicy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some(k => !['binary', 'profile'].includes(k))
    || typeof p.binary !== 'string' || !p.binary.startsWith('/') || /[\x00-\x1f]/.test(p.binary)
    || (p.profile !== undefined && (typeof p.profile !== 'string' || !/^[\w.-]+$/.test(p.profile)))) return undefined;
  return { binary: p.binary, ...(p.profile ? { profile: p.profile as string } : {}) };
}

export function documentSource(doc: unknown): { type: 'docx' | 'wiki'; token: string } | undefined {
  if (typeof doc !== 'string') return undefined;
  if (/^[A-Za-z0-9]{10,128}$/.test(doc)) return { type: 'docx', token: doc };
  try {
    const u = new URL(doc);
    const match = /^\/(docx|wiki)\/([A-Za-z0-9]{10,128})\/?$/.exec(u.pathname);
    if (u.protocol !== 'https:' || u.username || u.password || u.port
      || !/(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/.test(u.hostname) || !match) return undefined;
    return { type: match[1] as 'docx' | 'wiki', token: match[2] };
  } catch { return undefined; }
}

/** Only this read shortcut is brokered; raw APIs, profiles and writes keep their original identity path. */
export function ownerDocumentInvocation(args: readonly string[]): OwnerDocumentRequest | { unsupported: true } | undefined {
  if (args[0] !== 'docs' || args[1] !== '+fetch') return undefined;
  const flags = new Map<string, string>();
  for (let i = 2; i < args.length; i++) {
    const [flag, ...inline] = args[i].split('=');
    if (!['--doc', '--doc-format', '--scope', '--detail'].includes(flag) || flags.has(flag)) return { unsupported: true };
    const value = inline.length ? inline.join('=') : args[++i];
    if (value === undefined) return { unsupported: true };
    flags.set(flag, value);
  }
  const doc = flags.get('--doc'), format = flags.get('--doc-format') ?? 'xml';
  if (!documentSource(doc) || !['xml', 'markdown'].includes(format)
    || (flags.has('--scope') && flags.get('--scope') !== 'full')
    || (flags.has('--detail') && flags.get('--detail') !== 'simple')) return { unsupported: true };
  return { doc: doc!, format: format as OwnerDocumentRequest['format'] };
}

/** Wire shape the daemon accepts from the runner: a well-formed read, or only `{ unsupported: true }`. */
export function isOwnerDocumentInvocation(value: unknown): value is OwnerDocumentRequest | { unsupported: true } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.unsupported === true) return Object.keys(v).length === 1;
  return Object.keys(v).every(k => ['doc', 'format'].includes(k))
    && !!documentSource(v.doc) && (v.format === 'xml' || v.format === 'markdown');
}

export class LocalDocumentError extends Error {
  constructor(readonly code: string, readonly apiCode?: number) { super(code); }
}

const exec = promisify(execFile);
type Run = (binary: string, args: string[]) => Promise<unknown>;
async function runCli(binary: string, args: string[]): Promise<unknown> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(FEISHU_|LARK_|LARKSUITE_CLI_|BOTMUX_AS$)/.test(key)) delete env[key];
  }
  try {
    const { stdout } = await exec(binary, args, {
      env, encoding: 'utf8', timeout: 35_000, maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string };
    for (const text of [output.stdout, output.stderr]) {
      try {
        const value = JSON.parse(text ?? '');
        const code = value.code ?? value.error?.code;
        if (typeof code === 'number') throw apiError(code);
        const message = value.error?.message;
        if (typeof message === 'string') {
          const reason = message.startsWith('identity_app_mismatch:') ? 'app_mismatch'
            : message.startsWith('identity_user_mismatch:') ? 'owner_mismatch'
            : message.startsWith('identity_user_unverified:') ? 'identity_invalid' : undefined;
          if (reason) throw new LocalDocumentError(`local_document_${reason}`);
        }
      } catch (parsed) { if (parsed instanceof LocalDocumentError) throw parsed; }
    }
    throw new LocalDocumentError('local_document_cli_unavailable');
  }
}

function apiError(code: number): LocalDocumentError {
  const reason = code === 99991672 ? 'app_scope_missing'
    : code === 99991679 ? 'user_scope_missing'
    : code === 3380004 ? 'resource_forbidden'
    : code === 99991663 ? 'token_invalid'
    : code === 99991668 ? 'identity_invalid'
    : [99991661, 99991664, 99991665].includes(code) ? 'login_required' : 'api_failed';
  return new LocalDocumentError(`local_document_${reason}`, code);
}

export async function readLocalOwnerDocument(input: {
  policy: LocalOwnerDocumentPolicy; appId: string; ownerOpenId: string;
  request: OwnerDocumentRequest; isCurrent: () => boolean;
}, run: Run = runCli): Promise<unknown> {
  const source = documentSource(input.request.doc);
  if (!source || !['xml', 'markdown'].includes(input.request.format)
    || Object.keys(input.request).some(k => !['doc', 'format'].includes(k))) {
    throw new LocalDocumentError('invalid_document_read');
  }
  const prefix = input.policy.profile ? ['--profile', input.policy.profile] : [];
  const current = () => { if (!input.isCurrent()) throw new LocalDocumentError('local_document_context_changed'); };
  const call = async (args: string[]): Promise<any> => {
    current();
    const data = await run(input.policy.binary, [...prefix, '--error-format', 'json', ...args]);
    current();
    return data;
  };
  const api = async (method: string, path: string, extra: string[] = []) => {
    const result = await call(['api', method, path, '--as', 'user',
      '--expect-app-id', input.appId, '--expect-user-open-id', input.ownerOpenId, ...extra]);
    if (result?.code !== 0 || !result.data) throw apiError(typeof result?.code === 'number' ? result.code : -1);
    return result.data;
  };
  const verify = async () => {
    const profile = await call(['profile', 'list', '--json']);
    if (profile?.effective?.app_id !== input.appId) throw new LocalDocumentError('local_document_app_mismatch');
    const user = await api('GET', '/open-apis/authen/v1/user_info');
    if (user.open_id !== input.ownerOpenId) throw new LocalDocumentError('local_document_owner_mismatch');
  };
  await verify();
  let token = source.token;
  if (source.type === 'wiki') {
    const node = await api('GET', '/open-apis/wiki/v2/spaces/get_node', ['--params', JSON.stringify({ token })]);
    if (node.node?.obj_type !== 'docx' || !documentSource(node.node.obj_token)) throw new LocalDocumentError('local_document_type_unsupported');
    token = node.node.obj_token;
  }
  const document = await api('POST', `/open-apis/docs_ai/v1/documents/${token}/fetch`,
    ['--data', JSON.stringify({ format: input.request.format })]);
  if (typeof document.document?.content !== 'string'
    || (document.result !== undefined && document.result !== 'success')) throw new LocalDocumentError('local_document_content_unavailable');
  // The host login can change independently of a managed session; never return a stale account's result.
  await verify();
  current();
  return document;
}
