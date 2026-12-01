/**
 * 방장 브라우저 안에서 돌아가는 게임 서버.
 *
 * 예전에는 Supabase Edge Function + DB 가 하던 일을 그대로 한다:
 * core.js(방·게임 규칙, 봇) 를 메모리 DB 위에서 실행하고,
 * 참가자마다 "그 사람이 봐도 되는 상태"(공개 게임 상태 + 자기 손패)만 만들어 준다.
 * 네트워크(PeerJS)와는 무관한 순수 로직이라 Node 테스트에서도 그대로 쓴다.
 */
import { createCore, UserError } from './core.js';
import { createMemoryDb } from './memory-db.js';

export function createHost({ hostId, onChange = () => {}, botDelay, sleep } = {}) {
  const db = createMemoryDb({ onChange: () => onChange() });
  const core = createCore(db, { botDelay, sleep });
  const online = new Set([hostId]);
  let code = null;

  /** 봇 진행은 한 번에 하나만 (여러 요청이 겹쳐도 같은 봇이 두 번 두지 않게) */
  let botsRunning = false;
  let botsAgain = false;
  async function runBots() {
    if (!code) return;
    if (botsRunning) {
      botsAgain = true;
      return;
    }
    botsRunning = true;
    try {
      do {
        botsAgain = false;
        await core.runBots(code);
      } while (botsAgain);
    } catch (e) {
      console.error('runBots', e);
    } finally {
      botsRunning = false;
    }
  }

  /** core.handle 을 실행하고 { ok, ... } 형태로 돌려준다 (예전 Edge Function 응답과 같은 모양). */
  async function handle(userId, action, payload = {}) {
    try {
      const { runBots: needBots, ...result } = await core.handle(userId, action, payload);
      if (action === 'create' && result.code) code = result.code;
      if (needBots) runBots();
      return { ok: true, ...result };
    } catch (e) {
      if (e instanceof UserError) return { ok: false, error: e.message };
      console.error(e);
      return { ok: false, error: '오류가 발생했습니다. 잠시 후 다시 시도하세요.' };
    }
  }

  /** userId 에게 보낼 상태: 방 정보, 공개 게임 상태, 그 사람의 손패만, 채팅, 접속 중인 사람 */
  function stateFor(userId) {
    const room = code ? db.rooms.get(code) : null;
    if (!room) return { room: null };
    const hand = [...db.hands.entries()].find(([k, h]) => k.startsWith(code + ':') && h.userId === userId)?.[1];
    return structuredClone({
      room,
      game: db.games.get(code) || null,
      hand: hand ? { version: hand.version, tiles: hand.tiles } : null,
      messages: db.messages.filter((m) => m.room_code === code).slice(-100),
      online: room.members.filter((m) => m.userId && online.has(m.userId)).map((m) => m.userId),
    });
  }

  return {
    get code() { return code; },
    get room() { return code ? structuredClone(db.rooms.get(code) || null) : null; },
    handle,
    stateFor,
    isMember: (userId) => !!(code && db.rooms.get(code)?.members.some((m) => m.userId === userId)),
    setOnline(userId, on) {
      if (on) online.add(userId);
      else online.delete(userId);
    },
    snapshot: () => ({ code, db: db.snapshot() }),
    restore(snap) {
      db.restore(snap.db);
      code = snap.code;
    },
    /** 새로고침으로 복원한 직후 봇 차례였다면 이어서 진행한다. */
    resumeBots: runBots,
  };
}
