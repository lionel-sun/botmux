import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initWorkerPool, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import { getOwnerOpenId } from '../src/bot-registry.js';
import { readGlobalConfig } from '../src/global-config.js';

const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: (...args: any[]) => transport.send(...args), updateMessage: vi.fn(), deleteMessage: vi.fn(),
  MessageWithdrawnError: class extends Error {}, MessageUpdateExpiredError: class extends Error {},
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { larkAppId: 'app_restart', cliId: 'codex' }, resolvedAllowedUsers: [], botName: 'Test' })),
  getAllBots: vi.fn(() => []), getOwnerOpenId: vi.fn(() => 'ou_owner'),
}));
vi.mock('../src/global-config.js', async original => ({
  ...await original<typeof import('../src/global-config.js')>(), readGlobalConfig: vi.fn(() => ({})),
}));
vi.mock('../src/config.js', () => ({ config: {
  web: { externalHost: 'localhost' }, session: { dataDir: '/tmp/test-restart-interruption-dm' }, daemon: { backendType: 'tmux', cliId: 'codex' },
} }));
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(), cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(), closeSession: vi.fn(), updateSession: vi.fn(),
}));
vi.mock('../src/services/frozen-card-store.js', () => ({ loadFrozenCards: vi.fn(() => new Map()), saveFrozenCards: vi.fn() }));
vi.mock('../src/core/session-manager.js', () => ({ persistStreamCardState: vi.fn(), ensureSessionWhiteboard: vi.fn(), rememberLastCliInput: vi.fn() }));
vi.mock('../src/core/dashboard-events.js', () => ({ dashboardEventBus: { publish: vi.fn() } }));
vi.mock('../src/core/dashboard-rows.js', () => ({ composeRowFromActive: vi.fn() }));
vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ createCliAdapterSync: vi.fn() }));
vi.mock('../src/services/local-cli-opener.js', () => ({ isLocalCliOpenEnabled: vi.fn(() => false), isLocalCliOpenReady: vi.fn(() => false) }));

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let groupSend: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
  vi.clearAllMocks(); transport.send.mockReset();
  vi.mocked(getOwnerOpenId).mockReturnValue('ou_owner'); vi.mocked(readGlobalConfig).mockReturnValue({});
  groupSend = vi.fn(async () => 'om_group');
  initWorkerPool({ sessionReply: groupSend, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() } as any);
});
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const worker = Object.assign(new EventEmitter(), {
    killed: false, pid: 424242, send: vi.fn(), kill: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = {
    session: { sessionId: 'restart-session', rootMessageId: 'om_root', chatId: 'oc_group', title: 'Restart',
      status: 'active', createdAt: Date.now(), updatedAt: Date.now(), pid: null, chatType: 'group', workerGeneration: 1 },
    worker, workerPort: null, workerToken: null, workerGeneration: 1, larkAppId: 'app_restart',
    chatId: 'oc_group', chatType: 'group', scope: 'thread', spawnedAt: Date.now(),
    cliVersion: '1.0', lastMessageAt: Date.now(), hasHistory: false,
  } as unknown as DaemonSession;
  __testOnly_setupWorkerHandlers(ds, worker as any);
  return { ds, worker, notice: (message = 'interrupted task') => worker.emit('message', { type: 'user_notify', kind: 'restart_interruption', message, turnId: 'om_turn' }) };
}

describe('restart interruption notice goes to the owner by DM only', () => {
  it('DMs the owner with a stable idempotency key and never posts to the topic', async () => {
    const f = fixture();
    transport.send.mockImplementation(async (...args: any[]) => { await args[6].beforeWrite(); return 'om_dm'; });
    f.notice(); await flush();
    f.notice(); await flush();
    expect(transport.send).toHaveBeenCalledTimes(2);
    const [first, second] = transport.send.mock.calls;
    expect(first.slice(0, 4)).toEqual(['app_restart', 'ou_owner', 'interrupted task', 'text']);
    // Same worker, same notice: Lark dedupes the repeat by its uuid.
    expect(second[4]).toBe(first[4]);
    expect(groupSend).not.toHaveBeenCalled();
  });

  it.each(['no owner', 'muted'])('sends nothing when there is %s', async change => {
    if (change === 'no owner') vi.mocked(getOwnerOpenId).mockReturnValue(undefined);
    if (change === 'muted') vi.mocked(readGlobalConfig).mockReturnValue({ maintenance: { notifyOnRestart: false } } as any);
    const f = fixture();
    f.notice(); await flush();
    expect(transport.send).not.toHaveBeenCalled();
    expect(groupSend).not.toHaveBeenCalled();
  });

  it('drops the notice when the DM fails instead of falling back to the group', async () => {
    const f = fixture();
    transport.send.mockRejectedValue(new Error('dm unavailable'));
    f.notice(); await flush();
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(groupSend).not.toHaveBeenCalled();
  });

  it.each(['closed', 'worker', 'generation', 'anchor', 'app', 'owner', 'muted'])('withdraws a queued DM after %s changes', async change => {
    const f = fixture(); const delivered: string[] = [];
    transport.send.mockImplementation(async (...args: any[]) => {
      await wait(1000); await args[6].beforeWrite(); delivered.push(args[1]); return 'om_dm';
    });
    f.notice(); await vi.advanceTimersByTimeAsync(500);
    if (change === 'closed') f.ds.session.status = 'closed';
    if (change === 'worker') f.ds.worker = null;
    if (change === 'generation') f.ds.workerGeneration = (f.ds.workerGeneration ?? 0) + 1;
    if (change === 'anchor') f.ds.session.rootMessageId = 'om_new';
    if (change === 'app') f.ds.larkAppId = 'app_changed';
    if (change === 'owner') vi.mocked(getOwnerOpenId).mockReturnValue('ou_new');
    if (change === 'muted') vi.mocked(readGlobalConfig).mockReturnValue({ maintenance: { notifyOnRestart: false } } as any);
    await vi.advanceTimersByTimeAsync(500);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]); expect(groupSend).not.toHaveBeenCalled();
  });

  it('rechecks the owner on a transport retry and never posts to the group', async () => {
    const f = fixture(); const attempted: string[] = [];
    transport.send.mockImplementation(async (...args: any[]) => {
      await args[6].beforeWrite(); attempted.push(args[1]);
      await wait(500);
      vi.mocked(getOwnerOpenId).mockReturnValue('ou_new');
      await wait(500);
      await args[6].beforeWrite(); attempted.push(args[1]); return 'om_dm';
    });
    f.notice(); await vi.advanceTimersByTimeAsync(1000);
    expect(attempted).toEqual(['ou_owner']); expect(groupSend).not.toHaveBeenCalled();
    transport.send.mockImplementation(async (...args: any[]) => { await args[6].beforeWrite(); attempted.push(args[1]); return 'om_second'; });
    f.notice(); await flush();
    expect(attempted).toEqual(['ou_owner', 'ou_new']); expect(groupSend).not.toHaveBeenCalled();
  });
});
