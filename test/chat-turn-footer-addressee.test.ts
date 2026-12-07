/**
 * Chat-scope reply footer addressee (`发送给：`).
 *
 * One chat-scope session serves a whole group, so its creator (ownerOpenId)
 * is not who a later turn answers. The footer addresses the turn's human
 * sender, or — when the bot owner quotes another human's message — that
 * quoted human. Thread-scope sessions keep addressing the session owner.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginReplyTargetTurn,
  chatTurnFooterAddressee,
  chatTurnHumans,
  resolveOwnerQuotedFooterAddressee,
} from '../src/core/reply-target.js';
import { buildFooterAddressing } from '../src/utils/bot-routing.js';
import type { DaemonSession } from '../src/core/types.js';

const CREATOR = 'ou_creator';
const BOT_OWNER = 'ou_bot_owner';
const ASKER = 'ou_asker';
const BOT = 'ou_peer_bot';
const knownBots = new Set([BOT]);

function makeDs(scope: 'chat' | 'thread'): DaemonSession {
  return {
    scope,
    chatId: 'oc_group',
    session: {
      sessionId: 'sess',
      chatId: 'oc_group',
      rootMessageId: 'om_root',
      scope,
      ownerOpenId: CREATOR,
    },
  } as unknown as DaemonSession;
}

function turn(ds: DaemonSession, turnId: string, sender: string, isBot: boolean, footerAddresseeOpenId?: string): void {
  ds.session.quoteTargetId = turnId;
  ds.session.quoteTargetSenderOpenId = sender;
  ds.session.quoteTargetSenderIsBot = isBot;
  beginReplyTargetTurn(ds, undefined, turnId, new Date().toISOString(), {
    senderOpenId: sender,
    sourceMessageId: turnId,
    ...(footerAddresseeOpenId ? { footerAddresseeOpenId } : {}),
  });
}

/** What `botmux send` puts on the footer for this turn, absent other flags. */
function footerFor(ds: DaemonSession, turnId: string, opts: { hasExplicitMention?: boolean } = {}) {
  return buildFooterAddressing(ds.session, {
    isOncall: false,
    knownBotOpenIds: knownBots,
    hasExplicitMention: opts.hasExplicitMention,
    turnAddresseeOpenId: chatTurnFooterAddressee(ds.session, turnId, knownBots),
  }).sendTo;
}

function detail(sender: Record<string, unknown>) {
  return { items: [{ message_id: 'om_parent', sender }] };
}

describe('chat-scope footer addressee', () => {
  it('addresses the turn sender, not the session creator', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_creator_turn', CREATOR, false);
    turn(ds, 'om_asker_turn', ASKER, false);
    expect(footerFor(ds, 'om_asker_turn')).toBe(ASKER);
    expect(footerFor(ds, 'om_creator_turn')).toBe(CREATOR);
  });

  it('addresses the quoted human when the bot owner quotes them', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_owner_quote', BOT_OWNER, false, ASKER);
    expect(ds.session.turnReplyContexts?.om_owner_quote?.footerAddresseeOpenId).toBe(ASKER);
    expect(footerFor(ds, 'om_owner_quote')).toBe(ASKER);
  });

  it('keeps the turn sender separate from the quoted human', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_owner_quote', BOT_OWNER, false, ASKER);
    expect(chatTurnHumans(ds.session, 'om_owner_quote', knownBots)).toEqual({ senderOpenId: BOT_OWNER, quotedOpenId: ASKER });
    turn(ds, 'om_plain', ASKER, false);
    expect(chatTurnHumans(ds.session, 'om_plain', knownBots)).toEqual({ senderOpenId: ASKER, quotedOpenId: undefined });
  });

  it('addresses the bot owner when the quoted sender was not recorded (bot or failed lookup)', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_owner_quotes_bot', BOT_OWNER, false);
    expect(footerFor(ds, 'om_owner_quotes_bot')).toBe(BOT_OWNER);
  });

  it('never addresses a bot, falling back to the turn sender and then the owner', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_bot_addressee', BOT_OWNER, false, BOT);
    expect(footerFor(ds, 'om_bot_addressee')).toBe(BOT_OWNER);
    turn(ds, 'om_bot_turn', BOT, true);
    expect(footerFor(ds, 'om_bot_turn')).toBe(CREATOR);
  });

  it('keeps the session owner in thread scope and does not record an addressee there', () => {
    const ds = makeDs('thread');
    turn(ds, 'om_thread_turn', ASKER, false, 'ou_quoted');
    expect(ds.session.turnReplyContexts?.om_thread_turn?.footerAddresseeOpenId).toBeUndefined();
    expect(chatTurnFooterAddressee(ds.session, 'om_thread_turn', knownBots)).toBeUndefined();
    expect(footerFor(ds, 'om_thread_turn')).toBe(CREATOR);
  });

  it('lets an explicit mention suppress the per-turn addressee', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_mentioned', ASKER, false);
    expect(footerFor(ds, 'om_mentioned', { hasExplicitMention: true })).toBeUndefined();
  });

  it('keeps the owner fallback for a turn without a source message (stale session-wide sender)', () => {
    const ds = makeDs('chat');
    turn(ds, 'om_asker_turn', ASKER, false);
    // A scheduled turn records the context without its own inbound message;
    // the sender it copies is whoever spoke last, not this turn's requester.
    beginReplyTargetTurn(ds, 'om_shared_topic', 'schedule:task:run', new Date().toISOString());
    expect(ds.session.turnReplyContexts?.['schedule:task:run']?.replyTargetSenderOpenId).toBe(ASKER);
    expect(chatTurnFooterAddressee(ds.session, 'schedule:task:run', knownBots)).toBeUndefined();
    expect(footerFor(ds, 'schedule:task:run')).toBe(CREATOR);
  });

  it('keeps the owner fallback for a cross-chat follow-up whose sender belongs to another group', () => {
    const ds = makeDs('chat');
    ds.session.turnReplyContexts = { om_followed: {
      target: { mode: 'plain', chatId: 'oc_group' }, sourceMessageId: 'om_followed',
      replyTargetSenderOpenId: ASKER, replyTargetSenderIsBot: false, footerAddresseeOpenId: 'ou_quoted',
      crossChatOrigin: { sourceChatId: 'oc_other', followedChatId: 'oc_other', followedRootMessageId: 'om_other_root' },
    } };
    expect(chatTurnHumans(ds.session, 'om_followed', knownBots)).toEqual({});
    expect(footerFor(ds, 'om_followed')).toBe(CREATOR);
  });

  it('keeps the owner fallback for a turn without a frozen context or bot flag', () => {
    const ds = makeDs('chat');
    expect(chatTurnFooterAddressee(ds.session, 'om_unknown', knownBots)).toBeUndefined();
    ds.session.turnReplyContexts = { om_legacy: { target: { mode: 'plain', chatId: 'oc_group' }, sourceMessageId: 'om_legacy', replyTargetSenderOpenId: ASKER } };
    expect(chatTurnFooterAddressee(ds.session, 'om_legacy', knownBots)).toBeUndefined();
    expect(footerFor(ds, 'om_legacy')).toBe(CREATOR);
  });
});

describe('resolveOwnerQuotedFooterAddressee', () => {
  afterEach(() => { vi.useRealTimers(); });

  const base = { senderOpenId: BOT_OWNER, ownerOpenId: BOT_OWNER, parentId: 'om_parent', timeoutMs: 1_500 };

  it('returns the quoted human when the bot owner quotes them', async () => {
    const getMessageDetail = vi.fn(async () => detail({ id: ASKER, id_type: 'open_id', sender_type: 'user' }));
    await expect(resolveOwnerQuotedFooterAddressee({ ...base, getMessageDetail })).resolves.toBe(ASKER);
    expect(getMessageDetail).toHaveBeenCalledWith('om_parent');
  });

  it('ignores a quoted bot, the owner quoting themself and non-open_id senders', async () => {
    for (const sender of [
      { id: 'cli_peer', id_type: 'app_id', sender_type: 'app' },
      { id: BOT_OWNER, id_type: 'open_id', sender_type: 'user' },
      { id: 'on_union', id_type: 'union_id', sender_type: 'user' },
    ]) {
      await expect(resolveOwnerQuotedFooterAddressee({ ...base, getMessageDetail: async () => detail(sender) }))
        .resolves.toBeUndefined();
    }
  });

  it('does not look anything up for a non-owner sender or an unquoted message', async () => {
    const getMessageDetail = vi.fn(async () => detail({ id: ASKER, id_type: 'open_id', sender_type: 'user' }));
    await expect(resolveOwnerQuotedFooterAddressee({ ...base, senderOpenId: 'ou_someone', getMessageDetail }))
      .resolves.toBeUndefined();
    await expect(resolveOwnerQuotedFooterAddressee({ ...base, parentId: undefined, getMessageDetail }))
      .resolves.toBeUndefined();
    await expect(resolveOwnerQuotedFooterAddressee({ ...base, ownerOpenId: undefined, getMessageDetail }))
      .resolves.toBeUndefined();
    expect(getMessageDetail).not.toHaveBeenCalled();
  });

  it('omits the field when the lookup fails', async () => {
    await expect(resolveOwnerQuotedFooterAddressee({
      ...base, getMessageDetail: async () => { throw new Error('lark 230002'); },
    })).resolves.toBeUndefined();
    await expect(resolveOwnerQuotedFooterAddressee({
      ...base, getMessageDetail: () => { throw new Error('sync failure'); },
    })).resolves.toBeUndefined();
  });

  it('gives up after the timeout without waiting for a hung lookup', async () => {
    vi.useFakeTimers();
    const pending = resolveOwnerQuotedFooterAddressee({ ...base, getMessageDetail: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(pending).resolves.toBeUndefined();
  });
});
