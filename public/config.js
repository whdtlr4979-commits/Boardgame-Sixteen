// P2P 연결 설정 (선택 사항 — 비워 두면 PeerJS 공개 서버를 사용합니다)
//
// peer: PeerJS 옵션. 브라우저끼리 처음 서로를 찾을 때(시그널링)만 쓰이고, 게임 데이터는 거치지 않습니다.
//   직접 운영하는 PeerJS 서버를 쓰려면 예) { host: 'my-peer.example.com', port: 443, path: '/', secure: true }
//   회사·학교 네트워크처럼 직접 연결이 막힌 곳이 있다면 TURN 서버를 추가할 수 있습니다.
//   예) { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'turn:…', username: '…', credential: '…' }] } }
// botDelay: 봇이 한 수를 두기 전에 기다리는 시간(ms). 숫자 하나 또는 [최소, 최대].
window.SIXTEEN_CONFIG = {
  peer: {},
  botDelay: [3000, 5000],
};
