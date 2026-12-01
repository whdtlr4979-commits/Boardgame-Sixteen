/* global Peer */
/**
 * P2P 연결 계층 (서버·DB 없음).
 *
 * - 방을 만든 사람의 브라우저가 "방장"이 되어 게임 서버(host.js)를 직접 실행한다.
 * - 참가자는 WebRTC(PeerJS)로 방장 브라우저에 연결해 요청을 보내고,
 *   방장은 각 참가자에게 그 사람이 봐도 되는 상태(공개 상태 + 자기 손패)만 보낸다.
 * - PeerJS 공개 서버는 처음 서로를 찾을 때(시그널링)만 쓰이고 게임 데이터는 거치지 않는다.
 * - 봇 연습 게임은 네트워크 없이 내 브라우저 안에서만 돌아간다.
 *
 * app.js 는 예전과 같은 인터페이스(call, onRoom, onLobby, onKicked)만 사용한다.
 */
import { createHost } from './host.js';

const PEER_PREFIX = 'sixteen-room-';
const UID_KEY = 'sixteen.uid';
const HOST_KEY = 'sixteen.host';     // 내가 방장인 방 (새로고침하면 복원)
const JOIN_KEY = 'sixteen.joined';   // 내가 참가한 방 코드 (새로고침하면 다시 연결)
const HOST_TTL = 6 * 3600_000;
const CONNECT_TIMEOUT = 12_000;
const CALL_TIMEOUT = 15_000;
const RECONNECT_TRIES = 20;
const RECONNECT_GAP = 3000;
/** 참가자가 보낼 수 있는 요청 ('create' 는 자기 브라우저에서만) */
const GUEST_ACTIONS = new Set(['resume', 'profile', 'join', 'leave', 'addBot', 'kick', 'settings', 'start', 'play', 'pass', 'reset', 'replace', 'chat']);

const NOT_FOUND = '방을 찾을 수 없습니다. 초대 코드를 확인하고, 방장이 게임 화면을 열어 두었는지 확인하세요.';
const NO_SIGNAL = '온라인 연결 서버에 접속하지 못했습니다. 인터넷 연결을 확인하고 잠시 후 다시 시도하세요.';

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* 저장 불가 */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* 저장 불가 */ } },
};
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const randomId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
const peerIdOf = (code) => PEER_PREFIX + String(code).toLowerCase();

export function createNet(config, handlers) {
  const peerOptions = config.peer || {};
  const botDelay = config.botDelay;
  const notice = (msg, bad) => handlers.onNotice?.(msg, bad);

  let userId = store.get(UID_KEY);
  if (!userId) {
    userId = randomId();
    store.set(UID_KEY, userId);
  }
  let profile = null;

  // 방장일 때
  let host = null;
  let hostPeer = null;
  let practice = false;
  const guests = new Map(); // DataConnection -> { userId, member }

  // 참가자일 때
  let remote = null; // { peer, conn, code, pending, seq, closing }

  let roomState = null;

  /* ---------------- 공통: 받은 상태를 화면으로 ---------------- */

  function summarize(r) {
    const hostMember = r.members.find((m) => m.userId === r.host_id);
    return {
      code: r.code,
      name: r.name,
      host: hostMember ? hostMember.name : '',
      hostAvatar: hostMember ? hostMember.avatar : '🎲',
      members: r.members.map((m) => ({ name: m.name, avatar: m.avatar, isBot: m.isBot })),
      maxPlayers: r.max_players,
      rounds: r.rounds,
      status: r.status,
      createdAt: typeof r.created_at === 'number' ? r.created_at : Date.parse(r.created_at),
    };
  }

  function applyState(st) {
    if (!st?.room) {
      if (roomState) {
        exitRoom();
        handlers.onKicked('방이 닫혔습니다.');
      }
      return;
    }
    if (!st.room.members.some((m) => m.userId === userId)) {
      const wasMember = !!roomState;
      exitRoom();
      if (wasMember) handlers.onKicked('방에서 퇴장되었습니다.');
      return;
    }
    roomState = st;
    emitRoom();
    emitLobby();
  }

  function emitRoom() {
    const { room, game, hand, messages, online } = roomState;
    const me = room.members.find((m) => m.userId === userId);
    const view = room.status !== 'waiting' && game ? game.view : null;
    handlers.onRoom({
      ...summarize(room),
      you: me?.id,
      isHost: room.host_id === userId,
      hosting: !!host,
      practice: !!host && practice,
      memberList: room.members.map((m) => ({
        id: m.id,
        name: m.name,
        avatar: m.avatar,
        isBot: m.isBot,
        isHost: !!m.userId && m.userId === room.host_id,
        online: m.isBot || online.includes(m.userId),
      })),
      chat: messages.map((m) => ({
        id: m.id,
        system: m.system,
        text: m.text,
        t: Date.parse(m.created_at),
        from: m.system ? null : { id: m.member_id, name: m.name, avatar: m.avatar },
      })),
      game: view ? { ...view, hand: hand ? hand.tiles : null } : null,
    });
  }

  function emitLobby() {
    handlers.onLobby({ rooms: roomState ? [summarize(roomState.room)] : [], online: [] });
  }

  function exitRoom() {
    roomState = null;
    emitLobby();
  }

  /* ---------------- 방장: 내 브라우저가 게임 서버 ---------------- */

  function becomeHost(snapshot) {
    host = createHost({ hostId: userId, botDelay, onChange: scheduleFlush });
    if (snapshot) host.restore(snapshot);
  }

  let flushTimer = null;
  function scheduleFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, 0);
  }

  /** 바뀐 상태를 나와 참가자들에게 보내고, 새로고침에 대비해 저장한다. */
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!host) return;
    for (const [conn, g] of guests) {
      if (!g.userId) continue;
      if (host.isMember(g.userId)) {
        g.member = true;
        send(conn, { t: 'state', state: host.stateFor(g.userId) });
      } else if (g.member) {
        // 내보내졌거나 스스로 나간 참가자
        g.member = false;
        send(conn, { t: 'closed', reason: '방에서 퇴장되었습니다.' });
        setTimeout(() => conn.close(), 1000);
      }
    }
    applyState(host.stateFor(userId));
    if (host.room) store.set(HOST_KEY, JSON.stringify({ savedAt: Date.now(), practice, snap: host.snapshot() }));
    else store.del(HOST_KEY);
  }

  function send(conn, msg) {
    try {
      if (conn?.open) conn.send(msg);
    } catch { /* 연결 끊김 */ }
  }

  function openHostPeer(code, attempt = 0) {
    if (typeof Peer === 'undefined') {
      notice('온라인 연결 라이브러리를 불러오지 못해 친구가 참가할 수 없습니다. 새로고침해 보세요.', true);
      return;
    }
    const p = new Peer(peerIdOf(code), peerOptions);
    hostPeer = p;
    p.on('connection', acceptGuest);
    p.on('error', (err) => {
      if (hostPeer !== p) return;
      // 새로고침 직후에는 이전 연결이 아직 같은 ID를 쥐고 있을 수 있다 → 잠시 후 다시 시도
      if (err.type === 'unavailable-id' && attempt < 15) {
        p.destroy();
        setTimeout(() => { if (host && host.code === code && hostPeer === p) openHostPeer(code, attempt + 1); }, 2000);
        return;
      }
      if (['network', 'server-error', 'socket-error', 'socket-closed', 'unavailable-id', 'browser-incompatible'].includes(err.type)) {
        notice('온라인 연결 서버에 접속하지 못해 지금은 친구가 참가할 수 없습니다. 잠시 후 새로고침해 보세요.', true);
      }
    });
    // 시그널링 서버와 끊겨도 이미 연결된 참가자는 그대로 유지된다. 새 참가자를 받으려면 다시 연결.
    p.on('disconnected', () => {
      setTimeout(() => { if (hostPeer === p && !p.destroyed && p.disconnected) p.reconnect(); }, 3000);
    });
  }

  function acceptGuest(conn) {
    guests.set(conn, { userId: null, member: false });
    conn.on('data', async (msg) => {
      if (!host || !msg || typeof msg !== 'object') return;
      const g = guests.get(conn);
      if (!g) return;
      if (msg.t === 'hello') {
        const uid = String(msg.userId || '').slice(0, 64);
        if (!uid || uid === userId) {
          conn.close();
          return;
        }
        // 같은 사람이 다시 연결하면 이전 연결은 닫는다
        for (const [c, other] of guests) {
          if (c !== conn && other.userId === uid) {
            guests.delete(c);
            c.close();
          }
        }
        g.userId = uid;
        host.setOnline(uid, true);
        send(conn, { t: 'welcome', code: host.code });
        scheduleFlush();
        return;
      }
      if (msg.t === 'call' && g.userId) {
        const action = String(msg.action);
        const payload = { ...(msg.payload || {}) };
        let res;
        if (!GUEST_ACTIONS.has(action)) res = { ok: false, error: '허용되지 않은 요청입니다.' };
        else if (action === 'replace' && host.room?.members.find((m) => m.id === payload.id)?.userId === userId) {
          res = { ok: false, error: '방장은 봇으로 대체할 수 없습니다.' };
        } else {
          if (action === 'join') payload.code = host.code;
          res = await host.handle(g.userId, action, payload);
        }
        flush(); // 응답보다 새 상태가 먼저 도착하도록
        send(conn, { t: 'reply', id: msg.id, res });
      }
    });
    conn.on('close', () => {
      const g = guests.get(conn);
      guests.delete(conn);
      if (host && g?.userId && ![...guests.values()].some((x) => x.userId === g.userId)) {
        host.setOnline(g.userId, false);
        scheduleFlush();
      }
    });
  }

  /** 방장이 방을 닫는다: 참가자들에게 알리고 연결을 끊는다. */
  function closeHostedRoom(reason) {
    for (const conn of guests.keys()) send(conn, { t: 'closed', reason });
    const p = hostPeer;
    const conns = [...guests.keys()];
    guests.clear();
    hostPeer = null;
    host = null;
    store.del(HOST_KEY);
    // 'closed' 메시지가 전달될 시간을 준 뒤 연결을 끊는다
    setTimeout(() => {
      for (const c of conns) c.close();
      p?.destroy();
    }, 500);
  }

  /* ---------------- 참가자: 방장 브라우저에 연결 ---------------- */

  function connectRemote(code) {
    return new Promise((resolve, reject) => {
      if (typeof Peer === 'undefined') {
        reject(new Error('온라인 연결 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침하세요.'));
        return;
      }
      const peer = new Peer(peerOptions);
      const r = { peer, conn: null, code, pending: new Map(), seq: 0, closing: false };
      let settled = false;
      const fail = (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        r.closing = true;
        peer.destroy();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail(NOT_FOUND), CONNECT_TIMEOUT);
      peer.on('open', () => {
        const conn = peer.connect(peerIdOf(code), { reliable: true, serialization: 'json' });
        r.conn = conn;
        conn.on('open', () => conn.send({ t: 'hello', userId, profile }));
        conn.on('data', (msg) => {
          if (msg?.t === 'welcome') {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(r);
          } else onRemoteMessage(r, msg);
        });
        conn.on('close', () => onRemoteClose(r));
        conn.on('error', () => onRemoteClose(r));
      });
      peer.on('error', (err) => {
        if (!settled) fail(err.type === 'peer-unavailable' ? NOT_FOUND : NO_SIGNAL);
      });
    });
  }

  function remoteCall(action, payload = {}) {
    const r = remote;
    if (!r) return Promise.resolve({ ok: false, error: '참여 중인 방이 없습니다.' });
    return new Promise((resolve) => {
      const id = ++r.seq;
      const timer = setTimeout(() => {
        r.pending.delete(id);
        resolve({ ok: false, error: '방장의 응답이 없습니다. 연결 상태를 확인하세요.' });
      }, CALL_TIMEOUT);
      r.pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      send(r.conn, { t: 'call', id, action, payload });
    });
  }

  function onRemoteMessage(r, msg) {
    if (r !== remote || !msg) return;
    if (msg.t === 'reply') {
      r.pending.get(msg.id)?.(msg.res);
      r.pending.delete(msg.id);
    } else if (msg.t === 'state') {
      applyState(msg.state);
    } else if (msg.t === 'closed') {
      const quiet = r.leaving; // 내가 나가기를 눌러서 받은 알림이면 조용히 끝낸다
      disconnectRemote();
      store.del(JOIN_KEY);
      if (roomState && !quiet) {
        exitRoom();
        handlers.onKicked(msg.reason || '방이 닫혔습니다.');
      }
    }
  }

  function disconnectRemote() {
    const r = remote;
    remote = null;
    if (!r) return;
    r.closing = true;
    for (const done of r.pending.values()) done({ ok: false, error: '연결이 끊겼습니다.' });
    r.pending.clear();
    try { r.conn?.close(); } catch { /* 이미 닫힘 */ }
    setTimeout(() => r.peer.destroy(), 300);
  }

  /** 방장과의 연결이 갑자기 끊기면(방장 새로고침·네트워크) 잠시 동안 다시 연결을 시도한다. */
  async function onRemoteClose(r) {
    if (r.closing || r !== remote) return;
    const code = r.code;
    disconnectRemote();
    notice('방장과 연결이 끊겼습니다. 다시 연결하는 중…', true);
    for (let i = 0; i < RECONNECT_TRIES; i++) {
      if (remote || host || store.get(JOIN_KEY) !== code) return; // 그사이 다른 방으로 이동함
      try {
        const next = await connectRemote(code);
        if (remote || host || store.get(JOIN_KEY) !== code) {
          next.closing = true;
          next.peer.destroy();
          return;
        }
        remote = next;
        const res = await remoteCall('resume', { profile });
        if (res.ok && res.code) {
          notice('다시 연결되었습니다');
          return;
        }
        disconnectRemote();
        break;
      } catch {
        await new Promise((ok) => setTimeout(ok, RECONNECT_GAP));
      }
    }
    store.del(JOIN_KEY);
    if (roomState) {
      exitRoom();
      handlers.onKicked('방장과 연결이 끊어져 방을 나왔습니다.');
    }
  }

  /* ---------------- 요청 ---------------- */

  async function resume() {
    const saved = parse(store.get(HOST_KEY));
    if (saved?.snap && Date.now() - saved.savedAt < HOST_TTL) {
      becomeHost(saved.snap);
      practice = !!saved.practice;
      const res = await host.handle(userId, 'resume', { profile });
      if (res.ok && res.code) {
        flush();
        if (!practice) openHostPeer(res.code);
        host.resumeBots();
        return res;
      }
      host = null;
    }
    store.del(HOST_KEY);
    const code = store.get(JOIN_KEY);
    if (code) {
      notice('참가했던 방에 다시 연결하는 중…');
      try {
        remote = await connectRemote(code);
        const res = await remoteCall('resume', { profile });
        if (res.ok && res.code) return res;
        disconnectRemote();
      } catch { /* 방이 없어졌다 */ }
      store.del(JOIN_KEY);
    }
    return { ok: true, code: null };
  }

  async function create(payload) {
    await leave();
    becomeHost();
    const res = await host.handle(userId, 'create', payload);
    if (!res.ok) {
      host = null;
      return res;
    }
    practice = !!payload.practice;
    flush();
    if (!practice) openHostPeer(res.code);
    return res;
  }

  async function join({ code }) {
    code = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    if (!code) return { ok: false, error: '초대 코드를 입력하세요.' };
    if ((host && host.code === code) || (remote && remote.code === code)) return { ok: true, code };
    await leave();
    remote = await connectRemote(code);
    let res = await remoteCall('resume', { profile });
    if (!(res.ok && res.code === code)) res = await remoteCall('join', { profile, code });
    if (!res.ok) {
      disconnectRemote();
      return res;
    }
    store.set(JOIN_KEY, code);
    return res;
  }

  async function leave() {
    if (host) closeHostedRoom('방장이 방을 닫았습니다.');
    else if (remote) {
      remote.leaving = true;
      await remoteCall('leave');
      disconnectRemote();
    }
    store.del(JOIN_KEY);
    store.del(HOST_KEY);
    if (roomState) exitRoom();
    return { ok: true };
  }

  async function call(action, payload = {}) {
    try {
      if (action === 'resume') return await resume();
      if (action === 'create') return await create(payload);
      if (action === 'join') return await join(payload);
      if (action === 'leave') return await leave();
      if (host) {
        const res = await host.handle(userId, action, payload);
        flush();
        return res;
      }
      if (remote) return await remoteCall(action, payload);
      return { ok: false, error: '참여 중인 방이 없습니다.' };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function start(initialProfile) {
    profile = initialProfile;
    emitLobby();
    return userId;
  }

  async function setProfile(p) {
    profile = p;
    if (host || remote) await call('profile', { profile: p });
  }

  return {
    start, call, setProfile,
    get userId() { return userId; },
    get roomCode() { return roomState?.room.code ?? null; },
    get hosting() { return !!host; },
  };
}
