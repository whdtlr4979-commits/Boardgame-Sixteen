import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from '../public/host.js';

const A = { name: '방장', avatar: '🦊' };
const B = { name: '친구', avatar: '🐼' };
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  let changes = 0;
  const host = createHost({ hostId: 'h', botDelay: 0, sleep: async () => {}, onChange: () => changes++ });
  return { host, changes: () => changes };
}

test('방장 브라우저의 서버: 방 만들기 → 참가 → 상태 변경 알림', async () => {
  const { host, changes } = setup();
  const c = await host.handle('h', 'create', { profile: A, name: '방', maxPlayers: 4 });
  assert.equal(c.ok, true);
  assert.equal(host.code, c.code);
  const j = await host.handle('g', 'join', { profile: B, code: c.code });
  assert.equal(j.ok, true);
  assert.ok(host.isMember('g'));
  assert.ok(changes() > 0, '상태가 바뀌면 onChange 가 불린다');
  const bad = await host.handle('g', 'start');
  assert.deepEqual(bad, { ok: false, error: '방장만 할 수 있습니다.' });
});

test('각 참가자에게는 자기 손패만 보낸다', async () => {
  const { host } = setup();
  const { code } = await host.handle('h', 'create', { profile: A, maxPlayers: 4 });
  await host.handle('g', 'join', { profile: B, code });
  assert.equal((await host.handle('h', 'start')).ok, true);
  const sh = host.stateFor('h');
  const sg = host.stateFor('g');
  assert.ok(sh.hand.tiles.length > 0 && sg.hand.tiles.length > 0);
  const ids = (s) => new Set(s.hand.tiles.map((t) => t.id));
  const overlap = [...ids(sh)].filter((id) => ids(sg).has(id));
  assert.equal(overlap.length, 0, '서로 다른 손패');
  // 공개 상태에는 손패가 없다 (장수만)
  assert.ok(sg.game.view.players.every((p) => !('hand' in p)));
  // 방에 없는 사람은 아무것도 받지 못한다
  assert.equal(host.stateFor('stranger').hand, null);
});

test('접속 상태와 봇 진행', async () => {
  const { host } = setup();
  const { code } = await host.handle('h', 'create', { profile: A, maxPlayers: 4 });
  await host.handle('g', 'join', { profile: B, code });
  assert.deepEqual(host.stateFor('h').online, ['h']);
  host.setOnline('g', true);
  assert.deepEqual(host.stateFor('h').online.sort(), ['g', 'h']);
  await host.handle('h', 'addBot');
  await host.handle('h', 'start');
  // 봇 차례가 오면 봇이 알아서 둔다 (botDelay 0)
  for (let i = 0; i < 20; i++) await tick();
  const view = host.stateFor('h').game.view;
  assert.equal(view.phase, 'playing');
  assert.equal(view.players[view.current].isBot, false, '봇 차례에서 멈춰 있지 않다');
});

test('새로고침 대비 저장/복원', async () => {
  const { host } = setup();
  const { code } = await host.handle('h', 'create', { profile: A, maxPlayers: 4 });
  await host.handle('h', 'addBot');
  await host.handle('h', 'start');
  const snap = JSON.parse(JSON.stringify(host.snapshot()));
  const { host: again } = setup();
  again.restore(snap);
  assert.equal(again.code, code);
  const res = await again.handle('h', 'resume', { profile: A });
  assert.deepEqual(res, { ok: true, code });
  assert.deepEqual(again.stateFor('h').hand.tiles, host.stateFor('h').hand.tiles);
});
