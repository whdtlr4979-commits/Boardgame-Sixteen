// core.js 가 쓰는 메모리 DB 어댑터.
// 방장 브라우저가 게임 서버 역할을 할 때 방·게임 상태를 여기에 보관한다 (테스트에서도 사용).
// onChange 는 상태가 바뀔 때마다 불린다 (방장이 참가자들에게 새 상태를 보내는 데 사용).
import { ConflictError } from './core.js';

const clone = (x) => (x == null ? x : structuredClone(x));

export function createMemoryDb({ onChange = () => {} } = {}) {
  const rooms = new Map();
  const secrets = new Map();
  const games = new Map();
  const hands = new Map(); // `${code}:${memberId}` -> row
  let messages = [];
  let messageId = 0;

  const dropHands = (code) => {
    for (const k of [...hands.keys()]) if (k.startsWith(code + ':')) hands.delete(k);
  };

  return {
    rooms, secrets, games, hands,
    get messages() { return messages; },
    async getRoom(code) { return clone(rooms.get(code) || null); },
    async findRoomByMember(field, userId) {
      for (const r of rooms.values()) if (r.members.some((m) => m[field] === userId)) return clone(r);
      return null;
    },
    async insertRoom(room) {
      if (rooms.has(room.code)) return false;
      rooms.set(room.code, clone({ ...room, created_at: Date.now(), updated_at: Date.now() }));
      onChange();
      return true;
    },
    async updateRoom(code, version, patch) {
      const r = rooms.get(code);
      if (!r || r.version !== version) return false;
      rooms.set(code, clone({ ...r, ...patch, version: version + 1, updated_at: Date.now() }));
      onChange();
      return true;
    },
    async deleteRoom(code) {
      rooms.delete(code);
      secrets.delete(code);
      games.delete(code);
      dropHands(code);
      messages = messages.filter((m) => m.room_code !== code);
      onChange();
    },
    async loadGame(code) { return clone(secrets.get(code) || null); },
    async commitGame(code, expected, state, view, handRows, status) {
      const cur = secrets.get(code);
      let v;
      if (expected == null) v = (cur?.version || 0) + 1;
      else {
        if (!cur || cur.version !== expected) throw new ConflictError('version conflict');
        v = expected + 1;
      }
      secrets.set(code, clone({ state, version: v }));
      games.set(code, clone({ version: v, view }));
      dropHands(code);
      for (const h of handRows) hands.set(`${code}:${h.memberId}`, clone({ ...h, version: v }));
      const r = rooms.get(code);
      if (r && r.status !== status) rooms.set(code, { ...r, status, version: r.version + 1 });
      onChange();
      return v;
    },
    async clearGame(code) {
      secrets.delete(code);
      games.delete(code);
      dropHands(code);
      onChange();
    },
    async addMessage(msg) {
      messages.push(clone({ ...msg, id: ++messageId, created_at: new Date().toISOString() }));
      if (messages.length > 300) messages = messages.slice(-200);
      onChange();
    },
    async cleanup() {},

    /** 새로고침해도 이어서 할 수 있도록 전체 상태를 JSON 으로 저장/복원한다. */
    snapshot() {
      return clone({
        rooms: [...rooms], secrets: [...secrets], games: [...games], hands: [...hands], messages, messageId,
      });
    },
    restore(snap) {
      for (const [map, entries] of [[rooms, snap.rooms], [secrets, snap.secrets], [games, snap.games], [hands, snap.hands]]) {
        map.clear();
        for (const [k, v] of entries || []) map.set(k, v);
      }
      messages = snap.messages || [];
      messageId = snap.messageId || messages.length;
    },
  };
}
