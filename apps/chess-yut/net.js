// WebRTC p2p 연결. 플랫폼 KV는 연결 정보를 주고받을 때만 쓰고 곧바로 지운다.
// KV는 누구나 읽을 수 있고 연결 정보(SDP)에는 IP가 들어가므로, 초대 링크의 비밀값으로 암호화한다.
const KV = "/api/apps/chess-yut/kv/";
const WAIT_MS = 10 * 60 * 1000;
const enc = new TextEncoder();

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const digest = (text) => crypto.subtle.digest("SHA-256", enc.encode(text));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function newSecret() {
  return b64(crypto.getRandomValues(new Uint8Array(18))).replaceAll("+", "-").replaceAll("/", "_");
}

async function openRoom(secret) {
  const id = [...new Uint8Array(await digest(`room:${secret}`))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey("raw", await digest(`key:${secret}`), "AES-GCM", false, ["encrypt", "decrypt"]);
  const url = (slot) => `${KV}room:${id}:${slot}`;
  return {
    async put(slot, desc) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(desc)));
      const res = await fetch(url(slot), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: { iv: b64(iv), data: b64(data) } }),
      });
      if (!res.ok) throw new Error("연결 정보를 저장하지 못했습니다.");
    },
    async get(slot) {
      const res = await fetch(url(slot), { cache: "no-store" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error("연결 정보를 읽지 못했습니다.");
      const { value } = await res.json();
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(value.iv) }, key, unb64(value.data));
      return JSON.parse(new TextDecoder().decode(data));
    },
    clear(slots = ["offer", "answer"]) {
      for (const slot of slots) fetch(url(slot), { method: "DELETE", keepalive: true }).catch(() => {});
    },
  };
}

const newPeer = () => new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });

async function gathered(pc) {
  const done = new Promise((r) => {
    pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r());
  });
  await Promise.race([done, sleep(3000)]);
  return pc.localDescription.toJSON();
}

/** 채널을 { send, close }로 감싸고 열림/수신/끊김을 handlers로 알린다. */
function wire(pc, channel, handlers, onOpen) {
  let over = false;
  const lost = () => {
    if (over) return;
    over = true;
    pc.close();
    handlers.onClose();
  };
  channel.onopen = () => {
    onOpen?.();
    handlers.onOpen();
  };
  channel.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    handlers.onMessage(msg);
  };
  channel.onclose = lost;
  pc.addEventListener("connectionstatechange", () => pc.connectionState === "failed" && lost());
  return () => {
    over = true;
    pc.close();
  };
}

/** 방을 만들고 상대를 기다린다. 반환값의 ready는 초대 링크를 보내도 되는 시점이다. */
export function host(secret, handlers) {
  const pc = newPeer();
  const channel = pc.createDataChannel("game");
  let stopped = false;
  let room;
  const closePeer = wire(pc, channel, handlers, () => room.clear());
  const leave = () => room?.clear();
  addEventListener("pagehide", leave);

  const ready = (async () => {
    room = await openRoom(secret);
    await pc.setLocalDescription(await pc.createOffer());
    const offer = await gathered(pc);
    if (stopped) return;
    await room.put("offer", offer);
    if (stopped) room.clear(); // 저장 중에 취소하면 먼저 보낸 삭제가 헛돌 수 있다.
  })();

  const fail = () => {
    if (stopped) return;
    room.clear();
    closePeer();
    handlers.onClose();
  };
  const waitAnswer = async () => {
    const until = Date.now() + WAIT_MS;
    while (!stopped && Date.now() < until) {
      const answer = await room.get("answer").catch(() => null);
      if (answer && !stopped) return pc.setRemoteDescription(answer);
      await sleep(1500);
    }
    fail();
  };
  // ready 실패는 호출한 쪽에서 처리한다.
  ready.then(() => waitAnswer().catch(fail), () => {});

  return {
    ready,
    send: (msg) => channel.readyState === "open" && channel.send(JSON.stringify(msg)),
    close() {
      stopped = true;
      removeEventListener("pagehide", leave);
      leave();
      closePeer();
    },
  };
}

export function join(secret, handlers) {
  const pc = newPeer();
  let channel;
  let stopped = false;
  let room;
  let posted = false;
  let closePeer = () => pc.close();
  const leave = () => posted && room.clear(["answer"]);
  addEventListener("pagehide", leave);
  pc.ondatachannel = (e) => {
    channel = e.channel;
    closePeer = wire(pc, channel, handlers);
  };
  const connect = async () => {
    room = await openRoom(secret);
    const offer = await room.get("offer");
    if (!offer) throw new Error("방을 찾을 수 없습니다. 이미 시작했거나 닫힌 방입니다.");
    await pc.setRemoteDescription(offer);
    await pc.setLocalDescription(await pc.createAnswer());
    const answer = await gathered(pc);
    if (stopped) return;
    posted = true;
    await room.put("answer", answer);
    for (let k = 0; k < 40 && !stopped && channel?.readyState !== "open"; k++) await sleep(500);
    if (!stopped && channel?.readyState !== "open") {
      closePeer();
      throw new Error("상대와 직접 연결하지 못했습니다. 다른 네트워크(예: 같은 와이파이)에서 다시 시도해 주세요.");
    }
  };
  // 방장이 먼저 나갔거나 늦게 저장됐어도 내가 쓴 응답은 직접 지운다.
  const ready = connect().finally(() => {
    removeEventListener("pagehide", leave);
    leave();
  });
  return {
    ready,
    send: (msg) => channel?.readyState === "open" && channel.send(JSON.stringify(msg)),
    close() {
      stopped = true;
      closePeer();
    },
  };
}
