// Firestore 보안 규칙 시험: 공격하려는 쓰기가 실제로 막히는지, 정상 쓰기는 통과하는지 에뮬레이터에서 확인해요.
// 실행: cd tests && npm install && npm run rules
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDoc, getDocs, updateDoc, collection, query, where, limit, orderBy, writeBatch, deleteDoc, serverTimestamp, Timestamp, increment, collectionGroup, deleteField } from "firebase/firestore";

const env = await initializeTestEnvironment({ projectId: "demo-money", firestore: { rules: readFileSync(process.env.RULES_FILE || new URL("../firestore.rules", import.meta.url), "utf8") } });
const pw = (uid, id) => env.authenticatedContext(uid, { email: `${id}@money-sim.app`, firebase: { sign_in_provider: "password" } }).firestore();
const anon = () => env.authenticatedContext("anon1", { firebase: { sign_in_provider: "anonymous" } }).firestore();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
const EPOCH = Timestamp.fromMillis(0);

let pass = 0;
const fails = [];
async function t(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  await env.clearFirestore();
  try {
    await fn();
    pass++;
    console.log("  ok   ", name);
  } catch (e) {
    fails.push(name);
    console.log("  FAIL ", name, "\n        ", String(e.message || e).split("\n")[0], (String(e.stack || "").match(/rules\.test\.mjs:\d+/) || [""])[0]);
  }
}
const seed = async (fn) => env.withSecurityRulesDisabled(async (c) => fn(c.firestore()));
const seedBase = (db) =>
  Promise.all([
    setDoc(doc(db, "profiles/uA"), { id: "alice", name: "김철수", photo: "" }),
    setDoc(doc(db, "profiles/uB"), { id: "bob", name: "이영희", photo: "" }),
    setDoc(doc(db, "chats/uA_uB"), { members: ["uA", "uB"], last: "", lastAt: EPOCH, lastFrom: "", reads: {} }),
    setDoc(doc(db, "wallets/uA"), { bal: 1250000, rate: 0, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "init" } }),
    setDoc(doc(db, "wallets/uB"), { bal: 1250000, rate: 0, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "init" } }),
  ]);
const text = (from, to, s = "안녕") => ({ type: "text", text: s, from, to, at: serverTimestamp() });
const send = (db, from, to, payload, last = "m") => {
  const mref = doc(collection(db, "chats/uA_uB/messages"));
  const b = writeBatch(db);
  b.set(mref, payload ?? text(from, to));
  b.update(doc(db, "chats/uA_uB"), { last, lastAt: serverTimestamp(), lastFrom: from });
  return { b, mref };
};

console.log("\n[로그인 방식]");
await t("익명 계정은 프로필도 지갑도 대화도 못 읽어요", async () => {
  await seed(seedBase);
  const db = anon();
  await assertFails(getDoc(doc(db, "profiles/uA")));
  await assertFails(getDoc(doc(db, "wallets/uA")));
  await assertFails(getDoc(doc(db, "chats/uA_uB")));
  await assertFails(setDoc(doc(db, "profiles/anon1"), { id: "x", name: "홍길동", photo: "" }));
});
await t("로그인하지 않으면 아무것도 못 해요", async () => {
  await seed(seedBase);
  const db = env.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, "profiles/uA")));
  await assertFails(getDocs(collection(db, "profiles")));
});

console.log("\n[프로필]");
await t("내 프로필을 만들 수 있어요", async () => {
  const db = pw("uA", "alice");
  await assertSucceeds(setDoc(doc(db, "profiles/uA"), { id: "alice", name: "김철수", photo: "" }));
});
await t("아이디가 내 이메일과 다르면 못 만들어요 (남의 아이디 가로채기)", async () => {
  const db = pw("uA", "alice");
  await assertFails(setDoc(doc(db, "profiles/uA"), { id: "bob", name: "김철수", photo: "" }));
});
await t("남의 uid 자리에는 못 만들어요", async () => {
  const db = pw("uA", "alice");
  await assertFails(setDoc(doc(db, "profiles/uB"), { id: "alice", name: "김철수", photo: "" }));
});
await t("이름은 별명도 돼요 (1~20자, < > 없이)", async () => {
  const db = pw("uA", "alice");
  for (const name of ["<script>", "", "가".repeat(21)]) await assertFails(setDoc(doc(db, "profiles/uA"), { id: "alice", name, photo: "" }));
  await assertSucceeds(setDoc(doc(db, "profiles/uA"), { id: "alice", name: "철수123", photo: "" }));
});
await t("영문 이름은 허용돼요", async () => {
  const db = pw("uA", "alice");
  await assertSucceeds(setDoc(doc(db, "profiles/uA"), { id: "alice", name: "John Smith", photo: "" }));
});
await t("이름이 없던 옛 계정은 아이디를 이름으로 쓸 수 있어요", async () => {
  const db = pw("uA", "alice");
  await assertSucceeds(setDoc(doc(db, "profiles/uA"), { id: "alice", name: "alice", photo: "" }));
});
await t("아이디는 바꿀 수 없고 이름(규칙 안에서)·사진은 바꿀 수 있어요, 인증 표시는 관리자만", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "profiles/uA"), { name: "<b>x</b>" }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { name: "박지민", id: "evil" }));
  await assertSucceeds(updateDoc(doc(db, "profiles/uA"), { name: "박지민" }));
  await assertFails(updateDoc(doc(db, "profiles/uB"), { name: "박지민" }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { id: "evil" }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { blue: true }));
  const owner = env.authenticatedContext("uO", { email: "owner@money-sim.app", firebase: { sign_in_provider: "password" } }).firestore();
  await assertSucceeds(updateDoc(doc(owner, "profiles/uA"), { blue: true }));
  await assertFails(updateDoc(doc(owner, "profiles/uA"), { blue: "yes" }));
  await assertSucceeds(updateDoc(doc(db, "profiles/uA"), { photo: JPEG }));
});
await t("사진 자리에 자바스크립트·큰 값·다른 모양은 못 넣어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "profiles/uA"), { photo: "javascript:alert(1)" }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { photo: 'data:image/jpeg;base64,AAA");background:url(x' }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { photo: "data:image/svg+xml;base64,AAAA" }));
  await assertFails(updateDoc(doc(db, "profiles/uA"), { photo: "data:image/jpeg;base64," + "A".repeat(45000) }));
});
await t("남의 프로필은 고칠 수 없어요", async () => {
  await seed(seedBase);
  await assertFails(updateDoc(doc(pw("uB", "bob"), "profiles/uA"), { photo: JPEG }));
});
await t("이름으로 찾기는 한 번에 20명까지만, 한도 없이 전부 읽기는 막혀요", async () => {
  await seed(seedBase);
  const db = pw("uB", "bob");
  await assertSucceeds(getDocs(query(collection(db, "profiles"), where("name", ">=", "김"), where("name", "<=", "김"), limit(20))));
  await assertFails(getDocs(query(collection(db, "profiles"), limit(21))));
  await assertSucceeds(getDocs(query(collection(db, "profiles"), orderBy("name"), limit(20))));
  await assertFails(getDocs(collection(db, "profiles")));
});

console.log("\n[내 설정]");
await t("내 설정만 읽고 쓰고, 정해진 모양만 받아요", async () => {
  const db = pw("uA", "alice");
  await assertSucceeds(setDoc(doc(db, "users/uA"), { profile: { name: "철수", bio: "안녕" }, walls: { c: "white" }, updatedAt: 1 }));
  await assertFails(setDoc(doc(db, "users/uA"), { profile: { name: "철수", bio: "안녕" }, bank: { bal: 99999999 } }));
  await assertFails(setDoc(doc(db, "users/uA"), { profile: { name: "x".repeat(31), bio: "" } }));
  await assertFails(getDoc(doc(pw("uB", "bob"), "users/uA")));
  await assertFails(setDoc(doc(pw("uB", "bob"), "users/uA"), { profile: { name: "해킹", bio: "" } }));
});

console.log("\n[지갑: 토큰은 서버가 지켜요]");
await t("지갑은 정확히 0 토큰으로 한 번만, 프로필이 있을 때만 만들어요", async () => {
  const db = pw("uA", "alice");
  const w = { bal: 0, rate: 0, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "init" } };
  await assertFails(setDoc(doc(db, "wallets/uA"), w)); // 프로필이 아직 없어요
  await seed((s) => setDoc(doc(s, "profiles/uA"), { id: "alice", name: "김철수", photo: "" }));
  await assertFails(setDoc(doc(db, "wallets/uA"), { ...w, bal: 1250000 }));
  await assertFails(setDoc(doc(db, "wallets/uA"), { ...w, rate: 50 }));
  await assertSucceeds(setDoc(doc(db, "wallets/uA"), w));
  await sleep(2100);
  await assertFails(setDoc(doc(db, "wallets/uA"), w)); // 다시 만들어 돈을 되돌릴 수 없어요
});
await t("남의 지갑은 읽지도 만들지도 못해요", async () => {
  await seed(seedBase);
  await assertFails(getDoc(doc(pw("uB", "bob"), "wallets/uA")));
});
await t("토큰 값을 마음대로 고칠 수 없어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 999999999, wt: serverTimestamp(), op: { kind: "interest" } }));
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 999999999, wt: serverTimestamp(), op: { kind: "cheat" } }));
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: increment(5000000), wt: serverTimestamp(), op: { kind: "buy" }, rate: 50 }));
  await assertFails(updateDoc(doc(db, "wallets/uA"), { extra: 1, wt: serverTimestamp(), op: { kind: "init" } }));
});
await t("이자 상품: 정해진 값만 내고 살 수 있어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "wallets/uA"), { rate: 50, bal: 1250000, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "buy" } })); // 공짜
  await assertFails(updateDoc(doc(db, "wallets/uA"), { rate: 50, bal: 1250000 - 20000, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "buy" } })); // 5% 값으로 50%
  await assertSucceeds(updateDoc(doc(db, "wallets/uA"), { rate: 30, bal: 1250000 - 503, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "buy" } }));
  await sleep(2100);
  await assertFails(updateDoc(doc(db, "wallets/uA"), { rate: 10, bal: 1250000 - 503 - 70, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "buy" } })); // 낮은 이율로 갈아타기
});
await t("이자: 흐른 시간만큼의 복리만 받을 수 있어요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "wallets/uA"), { bal: 1250000, rate: 50, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "buy" } });
  });
  const db = pw("uA", "alice");
  const t0 = Date.now() - 7200e3;
  const to = (secs) => Timestamp.fromMillis(t0 + secs * 1000);
  // 1시간치 이자의 위쪽 한계는 약 57.9 토큰
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250000 + 5000, t: to(3600), wt: serverTimestamp(), op: { kind: "interest" } }));
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250000 + 59, t: to(3600), wt: serverTimestamp(), op: { kind: "interest" } }));
  await assertSucceeds(updateDoc(doc(db, "wallets/uA"), { bal: 1250000 + 57, t: to(3600), wt: serverTimestamp(), op: { kind: "interest" } }));
});
await t("이자: 시간을 거꾸로 돌리거나 미래로 보낼 수 없어요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "wallets/uA"), { bal: 1250000, rate: 50, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "buy" } });
  });
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250001, t: Timestamp.fromMillis(Date.now() + 3600e3), wt: serverTimestamp(), op: { kind: "interest" } })); // 미래
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250001, t: Timestamp.fromMillis(Date.now() - 9000e3), wt: serverTimestamp(), op: { kind: "interest" } })); // 과거로
});
await t("이자 상품이 없으면 이자를 못 받아요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250001, t: Timestamp.fromMillis(Date.now() - 3600e3), wt: serverTimestamp(), op: { kind: "interest" } }));
});
await t("지갑은 2초에 한 번만 쓸 수 있어요 (이자 쪼개기 반복 방지)", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "wallets/uA"), { bal: 1250000, rate: 50, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "buy" } });
  });
  const db = pw("uA", "alice");
  const t0 = Date.now() - 7200e3;
  await assertSucceeds(updateDoc(doc(db, "wallets/uA"), { bal: 1250010, t: Timestamp.fromMillis(t0 + 700e3), wt: serverTimestamp(), op: { kind: "interest" } }));
  await assertFails(updateDoc(doc(db, "wallets/uA"), { bal: 1250020, t: Timestamp.fromMillis(t0 + 1400e3), wt: serverTimestamp(), op: { kind: "interest" } }));
});

console.log("\n[선물과 토큰 받기]");
const gift = (from, to, amount) => ({ type: "gift", amount, from, to, at: serverTimestamp(), done: false });
await t("선물: 보낸 만큼 내 지갑이 줄 때만 보낼 수 있어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const { b, mref } = send(db, "uA", "uB", gift("uA", "uB", 300), "토큰 300 선물");
  b.update(doc(db, "wallets/uA"), { bal: 1250000 - 300, wt: serverTimestamp(), op: { kind: "gift", cid: "uA_uB", mid: mref.id } });
  await assertSucceeds(b.commit());
});
await t("선물: 지갑을 덜 줄이거나(공짜 선물) 지갑 없이 보내면 막혀요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const a = send(db, "uA", "uB", gift("uA", "uB", 300), "x");
  a.b.update(doc(db, "wallets/uA"), { bal: 1250000 - 100, wt: serverTimestamp(), op: { kind: "gift", cid: "uA_uB", mid: a.mref.id } });
  await assertFails(a.b.commit());
  const c = send(db, "uA", "uB", gift("uA", "uB", 300), "x");
  await assertFails(c.b.commit());
});
await t("선물: 남의 지갑을 늘리거나 건드리는 묶음은 막혀요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const a = send(db, "uA", "uB", gift("uA", "uB", 300), "x");
  a.b.update(doc(db, "wallets/uB"), { bal: 1250000 + 300, wt: serverTimestamp(), op: { kind: "gift", cid: "uA_uB", mid: a.mref.id } });
  await assertFails(a.b.commit());
});
await t("선물: 잔액보다 많이 보낼 수 없어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const a = send(db, "uA", "uB", gift("uA", "uB", 2000000), "x");
  a.b.update(doc(db, "wallets/uA"), { bal: 1250000 - 2000000, wt: serverTimestamp(), op: { kind: "gift", cid: "uA_uB", mid: a.mref.id } });
  await assertFails(a.b.commit());
});
await t("선물 받기: 받는 사람이 한 번만, 선물 금액만큼만 받아요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/g1"), { type: "gift", amount: 300, from: "uA", to: "uB", at: Timestamp.now(), done: false });
  });
  const bob = pw("uB", "bob");
  const claim = (db, bal) => {
    const b = writeBatch(db);
    b.update(doc(db, "chats/uA_uB/messages/g1"), { done: true });
    b.update(doc(db, "wallets/uB"), { bal, wt: serverTimestamp(), op: { kind: "claim", cid: "uA_uB", mid: "g1" } });
    return b;
  };
  await assertFails(claim(bob, 1250000 + 5000).commit()); // 더 받기
  await assertFails(claim(pw("uA", "alice"), 1250000 + 300).commit()); // 보낸 사람이 자기 선물 받기
  await assertSucceeds(claim(bob, 1250000 + 300).commit());
  await sleep(2100);
  await assertFails(claim(bob, 1250000 + 600).commit()); // 두 번 받기
});
await t("릴스 선물: 글쓴이에게 보낸 만큼만 지갑이 줄고, 받는 사람이 한 번만 받아요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "posts/p1"), { by: "uB", text: "릴스", at: Timestamp.now(), likes: {}, reposts: {}, rc: 0, parent: "" });
  });
  const A = pw("uA", "alice");
  const give = (db, to, amount, bal) => {
    const g = doc(collection(db, "postGifts"));
    const b = writeBatch(db);
    b.set(g, { from: "uA", to, post: "p1", amount, done: false, at: serverTimestamp() });
    b.update(doc(db, "wallets/uA"), { bal, wt: serverTimestamp(), op: { kind: "rgift", gid: g.id } });
    return { b, g };
  };
  await assertFails(give(A, "uB", 500, 1250000 - 100).b.commit()); // 덜 빼기
  await assertFails(give(A, "uC", 500, 1250000 - 500).b.commit()); // 글쓴이가 아닌 사람에게
  await assertFails(give(A, "uB", 2000000, 1250000 - 2000000).b.commit()); // 잔액보다 많이
  await assertFails(setDoc(doc(A, "postGifts/x1"), { from: "uA", to: "uB", post: "p1", amount: 500, done: false, at: serverTimestamp() })); // 지갑 없이
  const ok = give(A, "uB", 500, 1250000 - 500);
  await assertSucceeds(ok.b.commit());
  const B = pw("uB", "bob");
  await assertSucceeds(getDocs(query(collection(B, "postGifts"), where("to", "==", "uB"), limit(30))));
  await assertFails(getDocs(query(collection(B, "postGifts"), limit(30)))); // 남의 선물까지 보기
  const claim = (db, uid, bal) => {
    const b = writeBatch(db);
    b.update(doc(db, `postGifts/${ok.g.id}`), { done: true });
    b.update(doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind: "rclaim", gid: ok.g.id } });
    return b;
  };
  await assertFails(claim(B, "uB", 1250000 + 5000).commit()); // 더 받기
  await sleep(2100);
  await assertFails(claim(A, "uA", 1250000 - 500 + 500).commit()); // 보낸 사람이 받기
  await assertSucceeds(claim(B, "uB", 1250000 + 500).commit());
  await sleep(2100);
  await assertFails(claim(B, "uB", 1250000 + 1000).commit()); // 두 번 받기
});
await t("GIF 댓글: GIPHY 주소만", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "posts/p1"), { by: "uB", text: "릴스", at: Timestamp.now(), likes: {}, reposts: {}, rc: 0, parent: "" });
  });
  const A = pw("uA", "alice");
  const reply = (gif) => {
    const r = doc(collection(A, "posts"));
    const b = writeBatch(A);
    b.set(r, { by: "uA", text: "", gif, at: serverTimestamp(), likes: {}, reposts: {}, rc: 0, parent: "p1" });
    b.update(doc(A, "posts/p1"), { rc: increment(1), last: r.id });
    return b.commit();
  };
  await assertFails(reply("https://evil.example/x.webp"));
  await assertFails(reply("javascript:alert(1)"));
  await assertSucceeds(reply("https://media.giphy.com/media/3o7TKSjRrfIPjeiVyM/200w.webp"));
});
await t("Mapbox 토큰: 모두 읽고 관리자만 써요", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice"), O = pw("uOwner", "owner");
  const K = "pk.eyJ1IjoiYWJjZGVmZ2hpamtsbW5vcCIsImEiOiJjbDEyMzQ1Njc4OTAifQ.AbCdEfGhIjKlMnOpQr";
  await assertFails(setDoc(doc(A, "meta/mapbox"), { key: K }));
  await assertSucceeds(setDoc(doc(O, "meta/mapbox"), { key: K }));
  await assertFails(setDoc(doc(O, "meta/mapbox"), { key: "sk.abc" }));
  await assertFails(setDoc(doc(O, "meta/mapbox"), { key: "<script>" }));
  await assertFails(setDoc(doc(O, "meta/mapbox"), { key: K, x: 1 }));
  await assertSucceeds(getDoc(doc(A, "meta/mapbox")));
});
await t("GIF 검색 키: 모두 읽고 관리자만 써요", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice");
  await assertFails(setDoc(doc(A, "meta/giphy"), { key: "abcdefghij12345" }));
  await assertSucceeds(setDoc(doc(pw("uOwner", "owner"), "meta/giphy"), { key: "abcdefghij12345" }));
  await assertFails(setDoc(doc(pw("uOwner", "owner"), "meta/giphy"), { key: "<script>" }));
  await assertSucceeds(getDoc(doc(A, "meta/giphy")));
});
await t("전화번호 인증: 인증 전용 계정만 phones·verified·otp를 쓰고, 본인은 자기 인증 여부만 읽어요", async () => {
  await seed(seedBase);
  const V = pw("uV", "pv-b7917ab47e9eb46d478a");
  const A = pw("uA", "alice");
  await assertFails(setDoc(doc(A, "verified/uA"), { at: 1, tail: "5678" })); // 스스로 인증했다고 쓸 수 없어요
  await assertFails(setDoc(doc(A, "phones/h1"), { uid: "uA", at: 1 }));
  await assertFails(setDoc(doc(A, "otp/uA"), { h: "x" }));
  await assertSucceeds(setDoc(doc(V, "otp/uA"), { h: "x", c: "y", exp: 1, sent: 1, day: "d", n: 1, tries: 0 }));
  await assertSucceeds(setDoc(doc(V, "phones/h1"), { uid: "uA", at: 1 }));
  await assertFails(setDoc(doc(V, "phones/h1"), { uid: "uB", at: 2 })); // 이미 있는 번호를 다른 계정으로 바꿀 수 없어요
  await assertSucceeds(setDoc(doc(V, "verified/uA"), { at: 1, tail: "5678" }));
  await assertFails(setDoc(doc(V, "verified/uB"), { at: 1, tail: "5678", extra: 1 }));
  await assertSucceeds(getDoc(doc(A, "verified/uA")));
  await assertFails(getDoc(doc(A, "verified/uB"))); // 남의 인증 여부는 못 봐요
  await assertFails(getDoc(doc(A, "phones/h1")));
  await assertFails(getDoc(doc(A, "otp/uA")));
});
await t("도박장: 건 돈은 100의 배수, 잃으면 -건 돈, 1.5배는 +절반, 10배는 +9배만 지갑에 들어가요", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice");
  const day = Math.floor(Date.now() / 86400000);
  let net = 0; // 오늘 번 돈-잃은 돈 (앱이 기억해요)
  const bet = (amt, delta, nextNet = net + delta) => {
    const b = writeBatch(A);
    b.update(doc(A, "wallets/uA"), { bal: increment(delta), wt: serverTimestamp(), op: { kind: "bet", amt } });
    b.set(doc(A, "casino/uA"), { day, net: nextNet });
    return b.commit().then((r) => { net = nextNet; return r; });
  };
  await assertSucceeds(bet(100, -100)); // 잃음: 건 돈만큼 빠져요
  await assertFails(bet(100, -100)); // 2초 안에 또 쓸 수 없어요
  await sleep(2100);
  await assertSucceeds(bet(100, 50)); // 2칸: 1.5배 (절반이 더해져요)
  await sleep(2100);
  await assertSucceeds(bet(100, 900)); // 3칸: 10배 (9배가 더해져요)
  await sleep(2100);
  await assertFails(bet(100, 1000)); // 10배보다 더 받을 수 없어요
  await assertFails(bet(100, 0)); // 건 돈을 안 내고 0배도 안 돼요
  await assertFails(bet(100, -50)); // 덜 빠지는 것도 안 돼요
  await assertFails(bet(100, 30)); // 1.5배가 아니에요
  await assertFails(bet(150, -150)); // 100의 배수가 아니에요
  await assertFails(bet(200000, -200000)); // 너무 큰 돈은 안 돼요
  await assertFails(bet(0, 0)); // 0은 안 돼요
  let bal;
  await env.withSecurityRulesDisabled(async (c) => { bal = (await getDoc(doc(c.firestore(), "wallets/uA"))).data().bal; });
  if (bal !== 1250000 - 100 + 50 + 900) throw new Error("지갑이 " + bal + "이에요");
});
await t("도박장 하루 상한: 하루에 순이익 10만까지만, 기록을 거짓으로 적거나 따로 쓸 수 없어요", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice");
  const day = Math.floor(Date.now() / 86400000);
  const put = (delta, amt, c) => {
    const b = writeBatch(A);
    b.update(doc(A, "wallets/uA"), { bal: increment(delta), wt: serverTimestamp(), op: { kind: "bet", amt } });
    b.set(doc(A, "casino/uA"), c);
    return b.commit();
  };
  await assertFails(put(900, 100, { day, net: 0 })); // 이득을 0이라고 거짓으로
  await assertFails(put(900, 100, { day: day - 1, net: 900 })); // 어제 날짜로
  await assertFails(put(900, 100, { day, net: 900, extra: 1 })); // 다른 칸
  await assertFails(setDoc(doc(A, "casino/uA"), { day, net: -999999 })); // 지갑 없이 따로
  await assertSucceeds(put(900, 100, { day, net: 900 }));
  // 99,100 근처까지 오른 것으로 두고, 상한을 넘는 승리는 막혀요
  await seed((d) => setDoc(doc(d, "casino/uA"), { day, net: 99500 }));
  await sleep(2100);
  await assertFails(put(900, 100, { day, net: 100400 })); // 10만을 넘어요
  await assertSucceeds(put(-100, 100, { day, net: 99400 })); // 잃는 것은 언제나
  await sleep(2100);
  await assertSucceeds(put(50, 100, { day, net: 99450 })); // 상한 안
  // 다른 날은 0에서 다시
  await seed((d) => setDoc(doc(d, "casino/uA"), { day: day - 1, net: 99999 }));
  await sleep(2100);
  await assertSucceeds(put(900, 100, { day, net: 900 }));
  await assertFails(getDoc(doc(pw("uB", "bob"), "casino/uA"))); // 남의 기록
});
await t("상점: 정해진 값만 내고 가방에 하나씩, 이미 있으면 못 사고, 가방에 있는 것만 껴요", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice");
  const buy = (db, k, bal, items) => {
    const b = writeBatch(db);
    b.set(doc(db, "bag/uA"), { items });
    b.update(doc(db, "wallets/uA"), { bal, wt: serverTimestamp(), op: { kind: "deco", k } });
    return b.commit();
  };
  await assertFails(buy(A, "neon", 1250000 - 50, ["neon"])); // 덜 내기
  await assertFails(buy(A, "neon", 1250000 - 100, ["neon", "stars"])); // 하나 값으로 둘
  await assertFails(setDoc(doc(A, "bag/uA"), { items: ["neon"] })); // 돈 없이
  await assertFails(buy(A, "gold", 1250000 - 100, ["gold"])); // 이제 안 파는 것
  await assertSucceeds(buy(A, "neon", 1250000 - 100, ["neon"]));
  await sleep(2100);
  await assertFails(buy(A, "neon", 1250000 - 200, ["neon", "neon"])); // 두 번
  await assertSucceeds(buy(A, "stars", 1250000 - 200, ["neon", "stars"]));
  await assertFails(updateDoc(doc(A, "profiles/uA"), { gear: ["crown"] })); // 안 산 것
  await assertSucceeds(updateDoc(doc(A, "profiles/uA"), { gear: ["neon"] }));
  await assertSucceeds(updateDoc(doc(A, "profiles/uA"), { gear: [] }));
  await assertFails(getDoc(doc(pw("uB", "bob"), "bag/uA")));
  await sleep(2100);
  await assertFails(buy(pw("uB", "bob"), "crown", 1250000 - 100, ["crown"])); // 남의 지갑으로는 못 사요
});
await t("공모전: 관리자만 열고 닫고, 사진 하나·한 표, 표 수는 같은 묶음으로만", async () => {
  await seed(seedBase);
  const O = pw("uOwner", "owner"), A = pw("uA", "alice"), B = pw("uB", "bob");
  await assertFails(setDoc(doc(A, "contests/c1"), { title: "사진전", open: true, at: serverTimestamp(), n: 0 }));
  await assertSucceeds(setDoc(doc(O, "contests/c1"), { title: "사진전", open: true, at: serverTimestamp(), n: 0 }));
  const enter = (db, uid) => {
    const b = writeBatch(db);
    b.set(doc(db, `contests/c1/entries/${uid}`), { by: uid, img: JPEG, at: serverTimestamp(), votes: 0 });
    b.update(doc(db, "contests/c1"), { n: increment(1) });
    return b.commit();
  };
  await assertFails(setDoc(doc(A, "contests/c1/entries/uA"), { by: "uA", img: JPEG, at: serverTimestamp(), votes: 0 })); // 참가 수 없이
  await assertFails(enter(A, "uB")); // 남의 자리
  await assertSucceeds(enter(A, "uA"));
  await assertSucceeds(enter(B, "uB"));
  await assertFails(enter(A, "uA")); // 두 번
  const vote = (db, me, e, delta = 1) => {
    const b = writeBatch(db);
    b.set(doc(db, `contests/c1/votes/${me}`), { entry: e, at: serverTimestamp() });
    b.update(doc(db, `contests/c1/entries/${e}`), { votes: increment(delta) });
    return b.commit();
  };
  await assertFails(vote(A, "uA", "uA")); // 내 사진
  await assertFails(vote(B, "uB", "uA", 5)); // 표 부풀리기
  await assertFails(updateDoc(doc(B, "contests/c1/entries/uA"), { votes: increment(1) })); // 투표 없이
  await assertSucceeds(vote(B, "uB", "uA"));
  await assertFails(updateDoc(doc(B, "contests/c1/entries/uA"), { votes: increment(1) })); // 같은 표로 또
  // 취소
  const un = writeBatch(B); un.delete(doc(B, "contests/c1/votes/uB")); un.update(doc(B, "contests/c1/entries/uA"), { votes: increment(-1) });
  await assertSucceeds(un.commit());
  await assertSucceeds(vote(B, "uB", "uA"));
  await assertFails(updateDoc(doc(A, "contests/c1"), { open: false, end: serverTimestamp() }));
  await assertSucceeds(updateDoc(doc(O, "contests/c1"), { open: false, end: serverTimestamp() }));
  const un2 = writeBatch(B); un2.delete(doc(B, "contests/c1/votes/uB")); un2.update(doc(B, "contests/c1/entries/uA"), { votes: increment(-1) });
  await assertFails(un2.commit()); // 끝난 뒤엔 못 바꿔요
});
await t("접속 표시: 내 것만, 시각만", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice");
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp() })); // play 없이는 못 만들어요
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 5000 })); // 처음은 0
  await assertSucceeds(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 0 }));
  await assertFails(setDoc(doc(A, "presence/uB"), { at: serverTimestamp(), play: 0 }));
  await assertFails(setDoc(doc(A, "presence/uA"), { at: Timestamp.fromMillis(Date.now() + 9e8), play: 0 }));
  await assertSucceeds(getDocs(query(collection(pw("uB", "bob"), "presence"), limit(10))));
});
await t("플레이 시간: 실제 지난 시간보다 빨리 늘지 않고, 줄지도 않아요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "presence/uA"), { at: Timestamp.fromMillis(Date.now() - 60000), play: 100000 }); });
  const A = pw("uA", "alice");
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 100000 + 61000 })); // 지난 기록 이후 60초인데 61초
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 99000 })); // 줄이기
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp() })); // 지우기
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 100000.5 })); // 정수가 아니에요
  await assertSucceeds(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 100000 + 55000 }));
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 100000 + 55000 + 55000 })); // 방금 썼는데 또 55초
  // 오래 쉬었다 와도 한 번에 2분까지만
  await seed((d) => setDoc(doc(d, "presence/uA"), { at: Timestamp.fromMillis(Date.now() - 3600000), play: 0 }));
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 121000 }));
  await assertSucceeds(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 120000 }));
  // play가 없던 옛 문서도 이어 써요
  await seed((d) => setDoc(doc(d, "presence/uA"), { at: Timestamp.fromMillis(Date.now() - 60000) }));
  await assertSucceeds(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 50000 }));
});
await t("월급: 본 시간 5분마다 20 멸공, 받은 횟수는 같은 묶음으로만 늘고 본 시간을 넘을 수 없어요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "presence/uA"), { at: Timestamp.fromMillis(Date.now() - 60000), play: 1250000, paid: 0 }); });
  const A = pw("uA", "alice");
  const claim = (n, paid, bal = 20 * n) => {
    const b = writeBatch(A);
    b.update(doc(A, "wallets/uA"), { bal: increment(bal), wt: serverTimestamp(), op: { kind: "salary", n } });
    b.update(doc(A, "presence/uA"), { paid });
    return b.commit();
  };
  // 본 시간 1,250,000ms = 5분 4번(1,200,000)
  await assertFails(claim(5, 5)); // 5번은 아직 안 됐어요 (1,500,000 > 1,250,000)
  await assertFails(claim(4, 4, 50)); // 20 x 4가 아니에요
  await assertFails(claim(4, 1)); // 받은 횟수가 n만큼 안 늘었어요
  await assertFails(claim(4, 5)); // 받은 횟수를 더 늘려요
  await assertFails(claim(0, 0, 0)); // 0번
  await assertFails(updateDoc(doc(A, "presence/uA"), { paid: 4 })); // 지갑 없이 받은 횟수만
  await assertFails(updateDoc(doc(A, "wallets/uA"), { bal: increment(80), wt: serverTimestamp(), op: { kind: "salary", n: 4 } })); // 받은 횟수 없이 돈만
  await assertSucceeds(claim(4, 4));
  await sleep(2100);
  await assertFails(claim(1, 5)); // 이미 다 받았어요 (5번째는 1,500,000 필요)
  await assertFails(claim(4, 4)); // 같은 걸 또
  // 1분마다 쓰는 본 시간에서 받은 횟수를 바꿀 수 없어요
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 1250000 + 55000, paid: 0 }));
  await assertFails(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 1250000 + 55000, paid: 9 }));
  await assertSucceeds(setDoc(doc(A, "presence/uA"), { at: serverTimestamp(), play: 1250000 + 55000, paid: 4 }));
  // 남의 것
  await assertFails(updateDoc(doc(pw("uB", "bob"), "presence/uA"), { paid: 9 }));
});
await t("게임: 팀 고르기·점수는 4초마다 1~200씩, 팀 점수와 같은 묶음으로만", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "game/main"), { r: 0, b: 0 }); });
  const A = pw("uA", "alice"), B = pw("uB", "bob");
  await assertFails(setDoc(doc(A, "gamePlayers/uA"), { team: "x", name: "a", clicks: 0, at: serverTimestamp() }));
  await assertFails(setDoc(doc(A, "gamePlayers/uA"), { team: "b", name: "a", clicks: 5, at: serverTimestamp() }));
  await assertFails(setDoc(doc(A, "gamePlayers/uB"), { team: "b", name: "a", clicks: 0, at: serverTimestamp() }));
  await assertSucceeds(setDoc(doc(A, "gamePlayers/uA"), { team: "b", name: "앨리스", clicks: 0, at: serverTimestamp() }));
  await assertSucceeds(setDoc(doc(B, "gamePlayers/uB"), { team: "r", name: "밥", clicks: 0, at: serverTimestamp() }));
  await assertFails(updateDoc(doc(A, "gamePlayers/uA"), { team: "r" }));
  await sleep(4100);
  const flush = (db, uid, team, from, n, teamDelta = n) => { const b = writeBatch(db); b.update(doc(db, `gamePlayers/${uid}`), { clicks: from + n, at: serverTimestamp() }); b.update(doc(db, "game/main"), { [team]: increment(teamDelta) }); return b; };
  await assertFails(flush(A, "uA", "b", 0, 201).commit()); // 한 번에 너무 많이
  await assertFails(flush(A, "uA", "r", 0, 10).commit()); // 상대 팀 점수 올리기
  await assertFails(flush(A, "uA", "b", 0, 10, 50).commit()); // 팀 점수만 부풀리기
  await assertFails(updateDoc(doc(A, "game/main"), { b: increment(10) })); // 내 점수 없이
  await assertSucceeds(flush(A, "uA", "b", 0, 120).commit());
  await assertFails(flush(A, "uA", "b", 120, 10).commit()); // 4초 안에 또
  await assertSucceeds(flush(B, "uB", "r", 0, 80).commit());
  const g = (await getDoc(doc(A, "game/main"))).data();
  if (g.b !== 120 || g.r !== 80) throw new Error("점수가 달라요 " + JSON.stringify(g));
  await assertSucceeds(getDocs(query(collection(B, "gamePlayers"), orderBy("clicks", "desc"), limit(20))));
});
await t("거래: 글 올리기·완료 표시·지우기는 글쓴이만", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice"), B = pw("uB", "bob");
  const tr = { by: "uA", title: "자전거", want: "킥보드", price: 0, text: "거의 새것", img: "", done: false, at: serverTimestamp() };
  await assertFails(setDoc(doc(A, "trades/t1"), { ...tr, by: "uB" }));
  await assertFails(setDoc(doc(A, "trades/t1"), { ...tr, done: true }));
  await assertFails(setDoc(doc(A, "trades/t1"), { ...tr, price: -1 }));
  await assertFails(setDoc(doc(A, "trades/t1"), { ...tr, img: "javascript:alert(1)" }));
  await assertSucceeds(setDoc(doc(A, "trades/t1"), tr));
  await assertSucceeds(getDocs(query(collection(B, "trades"), orderBy("at", "desc"), limit(40))));
  await assertFails(updateDoc(doc(B, "trades/t1"), { done: true }));
  await assertFails(updateDoc(doc(A, "trades/t1"), { price: 5 }));
  await assertSucceeds(updateDoc(doc(A, "trades/t1"), { done: true }));
  await assertFails(deleteDoc(doc(B, "trades/t1")));
  await assertSucceeds(deleteDoc(doc(A, "trades/t1")));
});
await t("놀기: 약속 올리기·보기·참여·취소·지우기", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice"), B = pw("uB", "bob"), C = pw("uC", "carol");
  const plan = { by: "uA", title: "한강 치맥", place: "여의도", when: Date.now() + 864e5, text: "7시", vis: "all", invited: [], going: ["uA"], at: serverTimestamp() };
  await assertFails(setDoc(doc(A, "plans/p1"), { ...plan, by: "uB" }));
  await assertFails(setDoc(doc(A, "plans/p1"), { ...plan, going: ["uA", "uB"] }));
  await assertFails(setDoc(doc(A, "plans/p1"), { ...plan, title: "" }));
  await assertSucceeds(setDoc(doc(A, "plans/p1"), plan));
  await assertSucceeds(setDoc(doc(A, "plans/p2"), { ...plan, vis: "pick", invited: ["uA", "uB"] }));
  // 보기: 비공개는 초대된 사람만
  await assertSucceeds(getDoc(doc(C, "plans/p1")));
  await assertFails(getDoc(doc(C, "plans/p2")));
  await assertSucceeds(getDoc(doc(B, "plans/p2")));
  await assertSucceeds(getDocs(query(collection(C, "plans"), where("vis", "==", "all"), limit(30))));
  await assertFails(getDocs(query(collection(C, "plans"), limit(30))));
  await assertSucceeds(getDocs(query(collection(B, "plans"), where("invited", "array-contains", "uB"), limit(30))));
  // 참여: 나만 넣고 빼요
  await assertFails(updateDoc(doc(B, "plans/p1"), { going: ["uA", "uB", "uC"] }));
  await assertFails(updateDoc(doc(B, "plans/p1"), { going: ["uB"] }));
  await assertSucceeds(updateDoc(doc(B, "plans/p1"), { going: ["uA", "uB"] }));
  await assertFails(updateDoc(doc(C, "plans/p2"), { going: ["uA", "uC"] }));
  await assertFails(updateDoc(doc(B, "plans/p1"), { title: "바꾸기" }));
  await assertSucceeds(updateDoc(doc(B, "plans/p1"), { going: ["uA"] }));
  await assertFails(deleteDoc(doc(B, "plans/p1")));
  await assertSucceeds(deleteDoc(doc(A, "plans/p1")));
});
await t("땅: 한 칸 100 멸공에 사고, 나라에 팔면 50이 돌아와요 (지갑·땅 수와 한 묶음으로만)", async () => {
  await seed(seedBase);
  const A = pw("uA", "alice"), B = pw("uB", "bob");
  const ID = "22097_60465"; // 서울 시청 쪽 칸 (온 칸 넓이 약 34,900㎡)
  const land = { owner: "uA", name: "alice", i: 22097, j: 60465, blk: 13813779, area: 34000, price: 100, back: 50, at: serverTimestamp() };
  const W = (db, uid, bal, kind, cid = ID) => [doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind, cid } }];
  const C = (db, uid, n) => [doc(db, `landCount/${uid}`), { n }];
  const buy = (db, l, bal, id = ID, n = 1) => { const b = writeBatch(db); const u = l.owner === "uB" ? "uB" : "uA"; b.set(doc(db, `lands/${id}`), l); b.update(...W(db, u, bal, "land", id)); b.set(...C(db, u, n)); return b; };
  // 지갑 없이 땅만 만들기
  await assertFails(setDoc(doc(A, `lands/${ID}`), land));
  // 100 멸공보다 덜 내기, 값을 다르게 적기, 돌려받는 값을 부풀리기
  await assertFails(buy(A, land, 1250000 - 99).commit());
  await assertFails(buy(A, { ...land, price: 50, back: 25 }, 1250000 - 50).commit());
  await assertFails(buy(A, { ...land, back: 60 }, 1250000 - 100).commit());
  // 땅 수를 올리지 않거나 2 올리기
  { const b = writeBatch(A); b.set(doc(A, `lands/${ID}`), land); b.update(...W(A, "uA", 1250000 - 100, "land")); await assertFails(b.commit()); }
  await assertFails(buy(A, land, 1250000 - 100, ID, 2).commit());
  // 칸보다 넓다고 하기, 너무 작다고 하기 (거의 바다)
  await assertFails(buy(A, { ...land, area: 40000 }, 1250000 - 100).commit());
  await assertFails(buy(A, { ...land, area: 500 }, 1250000 - 100).commit());
  // 칸 번호와 문서 이름이 달라요, 한국 밖, 묶음 번호가 틀려요
  await assertFails(buy(A, land, 1250000 - 100, "22097_60466").commit());
  await assertFails(buy(A, { ...land, i: 10000 }, 1250000 - 100, "10000_60465").commit());
  await assertFails(buy(A, { ...land, blk: 13813780 }, 1250000 - 100).commit());
  // 남의 이름으로 사기
  { const b = writeBatch(A); b.set(doc(A, `lands/${ID}`), { ...land, owner: "uB" }); b.update(...W(A, "uA", 1250000 - 100, "land")); b.set(...C(A, "uA", 1)); await assertFails(b.commit()); }
  // 바닷가 칸: 일부만 땅이어도 돼요 (값은 같아요)
  await assertSucceeds(buy(A, { ...land, j: 60470, area: 12345 }, 1250000 - 100, "22097_60470").commit());
  await sleep(2100);
  await assertSucceeds(buy(A, land, 1250000 - 200, ID, 2).commit());
  await sleep(2100);
  // 이미 주인이 있는 땅은 못 사요, 고칠 수도 없어요
  await assertFails(buy(B, { ...land, owner: "uB", name: "bob" }, 1250000 - 100).commit());
  await assertFails(updateDoc(doc(A, `lands/${ID}`), { price: 1 }));
  // 팔기: 주인만, 50이 돌아와요, 땅 수도 하나 줄어요
  { const b = writeBatch(B); b.delete(doc(B, `lands/${ID}`)); b.update(...W(B, "uB", 1250000 + 50, "sell")); b.set(...C(B, "uB", 0)); await assertFails(b.commit()); }
  { const b = writeBatch(A); b.delete(doc(A, `lands/${ID}`)); b.update(...W(A, "uA", 1250000 - 200 + 100, "sell")); b.set(...C(A, "uA", 1)); await assertFails(b.commit()); } // 더 받기
  { const b = writeBatch(A); b.delete(doc(A, `lands/${ID}`)); b.update(...W(A, "uA", 1250000 - 200 + 50, "sell")); await assertFails(b.commit()); } // 땅 수를 그대로 두기
  { const b = writeBatch(A); b.update(...W(A, "uA", 1250000 - 200 + 50, "sell")); b.set(...C(A, "uA", 1)); await assertFails(b.commit()); } // 땅은 그대로 두고 돈만
  { const b = writeBatch(A); b.delete(doc(A, `lands/${ID}`)); b.update(...W(A, "uA", 1250000 - 200 + 50, "sell")); b.set(...C(A, "uA", 1)); await assertSucceeds(b.commit()); }
  // 땅 수는 내 것도 마음대로 못 고쳐요
  await assertFails(setDoc(doc(A, "landCount/uA"), { n: 99 }));
  // 목록: 300개까지
  await assertSucceeds(getDocs(query(collection(B, "lands"), where("blk", "in", [13813779, 13813780]), limit(300))));
  await assertFails(getDocs(query(collection(B, "lands"), limit(301))));
  // 랭킹: 땅 수 많은 순
  await assertSucceeds(getDocs(query(collection(B, "landCount"), orderBy("n", "desc"), limit(30))));
  await assertFails(getDocs(query(collection(B, "landCount"), limit(51))));
});
await t("땅 거래: 올린 땅만 사고, 대금은 보관 문서로 파는 사람이 받아 가요 (땅 수도 함께)", async () => {
  await seed(async (db) => {
    await seedBase(db);
    await setDoc(doc(db, "lands/22097_60465"), { owner: "uA", name: "alice", i: 22097, j: 60465, blk: 13813779, area: 34000, price: 100, back: 50, at: EPOCH });
    await setDoc(doc(db, "landCount/uA"), { n: 3 });
    await setDoc(doc(db, "landCount/uB"), { n: 1 });
  });
  const A = pw("uA", "alice"), B = pw("uB", "bob");
  const ID = "22097_60465";
  // 올리기: 주인만, 값(ask)만, 1 이상
  await assertFails(updateDoc(doc(B, `lands/${ID}`), { ask: 500 }));
  await assertFails(updateDoc(doc(A, `lands/${ID}`), { ask: 0 }));
  await assertFails(updateDoc(doc(A, `lands/${ID}`), { ask: 500, owner: "uB" }));
  await assertSucceeds(updateDoc(doc(A, `lands/${ID}`), { ask: 500 }));
  await assertSucceeds(getDocs(query(collection(B, "lands"), where("ask", ">", 0), orderBy("ask"), limit(40))));
  const PID = "pay1";
  const trade = (db, o = {}) => {
    const b = writeBatch(db);
    b.update(doc(db, `lands/${ID}`), { owner: "uB", name: "bob", ask: deleteField(), ...(o.land ?? {}) });
    b.set(doc(db, `landPay/${PID}`), { from: "uB", to: "uA", land: ID, amount: 500, done: false, at: serverTimestamp(), ...(o.pay ?? {}) });
    b.update(doc(db, "wallets/uB"), { bal: 1250000 - 500, wt: serverTimestamp(), op: { kind: "lbuy", cid: ID, pid: PID }, ...(o.wallet ?? {}) });
    b.set(doc(db, "landCount/uB"), { n: 2, ...(o.nb ?? {}) });
    b.set(doc(db, "landCount/uA"), { n: 2, ...(o.na ?? {}) });
    return b;
  };
  // 값을 덜 내기, 대금 문서를 싸게 만들기, 땅 수를 안 맞추기, 남의 땅 수를 마음대로 올리기
  await assertFails(trade(B, { wallet: { bal: 1250000 - 400 } }).commit());
  await assertFails(trade(B, { pay: { amount: 400 }, wallet: { bal: 1250000 - 400 } }).commit());
  await assertFails(trade(B, { nb: { n: 3 } }).commit());
  await assertFails(trade(B, { na: { n: 3 } }).commit());
  await assertFails(trade(B, { na: { n: 1 } }).commit());
  // 땅 주인이 아닌 사람 이름으로, 값이 붙은 채로 넘기기
  await assertFails(trade(B, { land: { owner: "uA" } }).commit());
  await assertFails(trade(B, { land: { ask: 500 } }).commit());
  // 내 땅을 내가 사기
  { const b = writeBatch(A); b.update(doc(A, `lands/${ID}`), { owner: "uA", ask: deleteField() }); b.set(doc(A, `landPay/x`), { from: "uA", to: "uA", land: ID, amount: 500, done: false, at: serverTimestamp() }); b.update(doc(A, "wallets/uA"), { bal: 1250000 - 500, wt: serverTimestamp(), op: { kind: "lbuy", cid: ID, pid: "x" } }); await assertFails(b.commit()); }
  await assertSucceeds(trade(B).commit());
  // 땅은 이제 bob 것이고 ask는 사라졌어요
  const sn = await getDoc(doc(B, `lands/${ID}`)); if (sn.data().owner !== "uB" || "ask" in sn.data()) throw new Error("땅이 넘어가야 해요");
  // 이미 팔린 땅은 다시 못 사요 (ask가 없어요)
  await sleep(2100);
  await assertFails(updateDoc(doc(A, `lands/${ID}`), { ask: 700 })); // 이제 alice 땅이 아니라 올릴 수 없어요
  // 대금 받기: 받는 사람만, 한 번, 금액만큼만
  const claim = (db, uid, bal, pid = PID) => { const b = writeBatch(db); b.update(doc(db, `landPay/${pid}`), { done: true }); b.update(doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind: "lclaim", cid: "", pid } }); return b; };
  await assertFails(claim(B, "uB", 1250000 - 500 + 500).commit());
  await assertFails(claim(A, "uA", 1250000 + 501).commit());
  await assertSucceeds(claim(A, "uA", 1250000 + 500).commit());
  await sleep(2100);
  await assertFails(claim(A, "uA", 1250000 + 1000).commit());
  // 받을 대금 목록은 내 것만
  await assertSucceeds(getDocs(query(collection(A, "landPay"), where("to", "==", "uA"), limit(30))));
  await assertFails(getDocs(query(collection(B, "landPay"), where("to", "==", "uA"), limit(30))));
});
await t("통행료: 남의 땅에 들어가면 10 멸공을 맡기고, 주인이 받아 가요 (같은 칸은 1시간 뒤에 다시)", async () => {
  await seed(async (db) => {
    await seedBase(db);
    await setDoc(doc(db, "lands/22097_60465"), { owner: "uA", name: "alice", i: 22097, j: 60465, blk: 13813779, area: 34000, price: 100, back: 50, at: EPOCH });
    await setDoc(doc(db, "lands/22097_60466"), { owner: "uB", name: "bob", i: 22097, j: 60466, blk: 13813779, area: 34000, price: 100, back: 50, at: EPOCH });
    // 오래전에 받아 간 통행료 (다시 내도 돼요)
    await setDoc(doc(db, "landToll/uB_22097_60467"), { from: "uB", to: "uA", land: "22097_60467", amount: 10, done: true, at: EPOCH });
    await setDoc(doc(db, "lands/22097_60467"), { owner: "uA", name: "alice", i: 22097, j: 60467, blk: 13813779, area: 34000, price: 100, back: 50, at: EPOCH });
  });
  const A = pw("uA", "alice"), B = pw("uB", "bob");
  const L = "22097_60465", TID = `uB_${L}`;
  const toll = (db, uid, tid, land, o = {}, bal = 1250000 - 10, fn = "set") => {
    const b = writeBatch(db);
    const data = { from: uid, to: uid === "uB" ? "uA" : "uB", land, amount: 10, done: false, at: serverTimestamp(), ...o };
    b[fn](doc(db, `landToll/${tid}`), data);
    b.update(doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind: "toll", pid: tid } });
    return b;
  };
  // 값을 다르게, 덜 내기, 남의 이름으로, 문서 이름이 다르게, 주인이 아닌 사람에게, 내 땅에서
  await assertFails(toll(B, "uB", TID, L, { amount: 1 }, 1250000 - 1).commit());
  await assertFails(toll(B, "uB", TID, L, {}, 1250000 - 5).commit());
  await assertFails(toll(B, "uB", TID, L, { from: "uA" }).commit());
  await assertFails(toll(B, "uB", "uB_x", L).commit());
  await assertFails(toll(B, "uB", TID, L, { to: "uB" }).commit());
  await assertFails(toll(A, "uA", `uA_${L}`, L, { to: "uA" }).commit());
  await assertFails(toll(B, "uB", "uB_22097_99999", "22097_99999", { to: "uA" }).commit()); // 주인 없는 칸
  // 지갑 없이 통행료 문서만
  await assertFails(setDoc(doc(B, `landToll/${TID}`), { from: "uB", to: "uA", land: L, amount: 10, done: false, at: serverTimestamp() }));
  await assertSucceeds(toll(B, "uB", TID, L).commit());
  await sleep(2100);
  // 받아 가기 전에는 같은 칸에 다시 못 내요
  await assertFails(toll(B, "uB", TID, L, {}, 1250000 - 20, "set").commit());
  // 받기: 주인만, 10만큼만, 한 번
  const claim = (db, uid, bal, tid = TID) => { const b = writeBatch(db); b.update(doc(db, `landToll/${tid}`), { done: true }); b.update(doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind: "tclaim", pid: tid } }); return b; };
  await assertFails(claim(B, "uB", 1250000 - 10 + 10).commit());
  await assertFails(claim(A, "uA", 1250000 + 11).commit());
  await assertSucceeds(claim(A, "uA", 1250000 + 10).commit());
  await sleep(2100);
  await assertFails(claim(A, "uA", 1250000 + 20).commit());
  // 받아 간 지 1시간이 안 됐으면 다시 못 내요
  await assertFails(toll(B, "uB", TID, L, {}, 1250000 - 20, "update").commit());
  // 1시간이 지난 통행료(오래전 것)는 다시 낼 수 있어요
  await assertSucceeds(toll(B, "uB", "uB_22097_60467", "22097_60467", {}, 1250000 - 20, "update").commit());
  // 받을 통행료 목록은 내 것만
  await assertSucceeds(getDocs(query(collection(A, "landToll"), where("to", "==", "uA"), limit(30))));
  await assertFails(getDocs(query(collection(B, "landToll"), where("to", "==", "uA"), limit(30))));
});
await t("선물 취소: 보낸 사람만, 받기 전에 한 번, 금액만큼만 돌아와요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/g1"), { type: "gift", amount: 300, from: "uA", to: "uB", at: Timestamp.now(), done: false });
  });
  const un = (db, uid, bal) => {
    const b = writeBatch(db);
    b.update(doc(db, "chats/uA_uB/messages/g1"), { done: true, cancel: true });
    b.update(doc(db, `wallets/${uid}`), { bal, wt: serverTimestamp(), op: { kind: "ungift", cid: "uA_uB", mid: "g1" } });
    return b;
  };
  const alice = pw("uA", "alice");
  await assertFails(un(alice, "uA", 1250000 + 5000).commit()); // 더 돌려받기
  await assertFails(un(pw("uB", "bob"), "uB", 1250000 + 300).commit()); // 받는 사람이 취소
  await assertSucceeds(un(alice, "uA", 1250000 + 300).commit());
  await sleep(2100);
  await assertFails(un(alice, "uA", 1250000 + 600).commit()); // 두 번 취소
  const bobDb = pw("uB", "bob");
  const b = writeBatch(bobDb);
  b.update(doc(bobDb, "chats/uA_uB/messages/g1"), { done: true });
  await assertFails(b.commit()); // 취소된 선물 받기
});
await t("선물 받기: 선물 메시지를 거치지 않고 지갑만 늘릴 수 없어요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/g1"), { type: "gift", amount: 300, from: "uA", to: "uB", at: Timestamp.now(), done: false });
  });
  const bob = pw("uB", "bob");
  await assertFails(updateDoc(doc(bob, "wallets/uB"), { bal: 1250000 + 300, wt: serverTimestamp(), op: { kind: "claim", cid: "uA_uB", mid: "g1" } }));
});
await t("토큰 요청 카드는 받는 사람만 '보냈어요'로 바꿔요", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/r1"), { type: "request", amount: 200, from: "uA", to: "uB", at: Timestamp.now(), done: false });
  });
  await assertFails(updateDoc(doc(pw("uA", "alice"), "chats/uA_uB/messages/r1"), { done: true }));
  await assertSucceeds(updateDoc(doc(pw("uB", "bob"), "chats/uA_uB/messages/r1"), { done: true }));
});

console.log("\n[대화]");
await t("대화 만들기: 사전순 짝, 내가 들어 있고 둘 다 프로필이 있어야 해요", async () => {
  await seed((s) => Promise.all([setDoc(doc(s, "profiles/uA"), { id: "alice", name: "김철수", photo: "" }), setDoc(doc(s, "profiles/uB"), { id: "bob", name: "이영희", photo: "" })]));
  const db = pw("uA", "alice");
  const base = { last: "", lastFrom: "", lastAt: EPOCH, reads: {} };
  await assertFails(setDoc(doc(db, "chats/uB_uA"), { ...base, members: ["uB", "uA"] })); // 정렬 아님
  await assertFails(setDoc(doc(db, "chats/uA_uZ"), { ...base, members: ["uA", "uZ"] })); // 없는 사람
  await assertFails(setDoc(doc(db, "chats/uX_uY"), { ...base, members: ["uX", "uY"] })); // 나와 무관
  await assertFails(setDoc(doc(db, "chats/아무거나"), { ...base, members: ["uA", "uB"] })); // 아이디 불일치
  await assertFails(setDoc(doc(db, "chats/uA_uB"), { ...base, members: ["uA", "uB"], last: "광고 문구" }));
  await assertSucceeds(setDoc(doc(db, "chats/uA_uB"), { ...base, members: ["uA", "uB"] }));
});
await t("글을 보내면 대화 문서도 함께 갱신돼야 하고, 참가자만 보낼 수 있어요", async () => {
  await seed(seedBase);
  const a = send(pw("uA", "alice"), "uA", "uB", null, "안녕");
  await assertSucceeds(a.b.commit());
  // 대화 문서 갱신 없이 메시지만 (속도 제한 우회)
  const db = pw("uB", "bob");
  await assertFails(setDoc(doc(collection(db, "chats/uA_uB/messages")), text("uB", "uA")));
  // 제3자
  await seed((s) => setDoc(doc(s, "profiles/uC"), { id: "carol", name: "박지민", photo: "" }));
  const c = send(pw("uC", "carol"), "uC", "uA", null, "침입");
  await assertFails(c.b.commit());
});
await t("글 속도 제한: 0.6초 안에 연달아 보내면 막혀요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertSucceeds(send(db, "uA", "uB", null, "1").b.commit());
  await assertFails(send(db, "uA", "uB", null, "2").b.commit());
  await sleep(700);
  await assertSucceeds(send(db, "uA", "uB", null, "3").b.commit());
});
await t("남의 이름으로 보내거나(from 위조) 시각을 속일 수 없어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  await assertFails(send(db, "uA", "uB", text("uB", "uA")).b.commit());
  const m = send(db, "uA", "uB", { ...text("uA", "uB"), at: Timestamp.fromMillis(1) }).b;
  await assertFails(m.commit());
  const bad = send(db, "uA", "uB", { ...text("uA", "uB"), extra: "x" }).b;
  await assertFails(bad.commit());
});
await t("너무 긴 글, 빈 글, 이상한 종류, 잘못된 사진은 막혀요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const tries = [
    text("uA", "uB", "x".repeat(1001)),
    text("uA", "uB", ""),
    { type: "virus", from: "uA", to: "uB", at: serverTimestamp() },
    { type: "photo", img: "javascript:alert(1)", from: "uA", to: "uB", at: serverTimestamp() },
    { type: "photo", img: "data:image/jpeg;base64," + "A".repeat(150000), from: "uA", to: "uB", at: serverTimestamp() },
    { type: "photo", img: 'data:image/jpeg;base64,AAAA"onerror="alert(1)', from: "uA", to: "uB", at: serverTimestamp() },
  ];
  for (const p of tries) {
    await assertFails(send(db, "uA", "uB", p).b.commit());
    await sleep(650);
  }
  await assertSucceeds(send(db, "uA", "uB", { type: "photo", img: JPEG, from: "uA", to: "uB", at: serverTimestamp() }).b.commit());
});
await t("GIF와 음성 메모: 정해진 모양만 보낼 수 있어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const at = serverTimestamp();
  const GIF = "https://media.giphy.com/media/aBcDe12345/200w.webp";
  const AUD = "data:audio/mp4;base64,AAAAGGZ0eXBtcDQy";
  const bad = [
    { type: "gif", gif: "https://evil.example/a.gif", r: 800, from: "uA", to: "uB", at },
    { type: "gif", gif: GIF + "?x=1", r: 800, from: "uA", to: "uB", at },
    { type: "gif", gif: GIF, r: 5, from: "uA", to: "uB", at },
    { type: "voice", audio: "data:audio/mp4;base64," + "A".repeat(190000), dur: 5, bars: "123", from: "uA", to: "uB", at },
    { type: "voice", audio: "data:text/html;base64,AAAA", dur: 5, bars: "123", from: "uA", to: "uB", at },
    { type: "voice", audio: AUD, dur: 0, bars: "123", from: "uA", to: "uB", at },
    { type: "voice", audio: AUD, dur: 61, bars: "123", from: "uA", to: "uB", at },
    { type: "voice", audio: AUD, dur: 5, bars: "12<script>", from: "uA", to: "uB", at },
    { type: "voice", audio: AUD, dur: 5, bars: "123", extra: 1, from: "uA", to: "uB", at },
  ];
  for (const p of bad) {
    await assertFails(send(db, "uA", "uB", p).b.commit());
    await sleep(650);
  }
  await assertSucceeds(send(db, "uA", "uB", { type: "gif", gif: GIF, r: 800, from: "uA", to: "uB", at: serverTimestamp() }).b.commit());
  await sleep(650);
  await assertSucceeds(send(db, "uA", "uB", { type: "voice", audio: AUD, dur: 9, bars: "0123456789", from: "uA", to: "uB", at: serverTimestamp() }).b.commit());
});
await t("답장: 글에 인용(re, 1~80자 글)을 붙일 수 있어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const m = (extra) => ({ type: "text", text: "응", from: "uA", to: "uB", at: serverTimestamp(), ...extra });
  await assertSucceeds(send(db, "uA", "uB", m({ re: "안녕하세요" })).b.commit());
  await sleep(700);
  await assertFails(send(db, "uA", "uB", m({ re: "" })).b.commit()); // 빈 인용
  await sleep(700);
  await assertFails(send(db, "uA", "uB", m({ re: "가".repeat(81) })).b.commit()); // 너무 길어요
  await sleep(700);
  await assertFails(send(db, "uA", "uB", m({ re: 5 })).b.commit()); // 글이 아니에요
  await sleep(700);
  await assertFails(send(db, "uA", "uB", m({ re: "a", extra: 1 })).b.commit()); // 다른 칸
  await sleep(700);
  await assertFails(send(db, "uA", "uB", { type: "gif", gif: "https://media.giphy.com/media/aBcDe12345/200w.webp", r: 800, re: "x", from: "uA", to: "uB", at: serverTimestamp() }).b.commit()); // 글이 아닌 메시지에는 인용 못 붙여요
});
await t("음성 메모: 실제 소리 크기(수 KB~17만 글자)도 보낼 수 있어요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const b64 = (n) => { let s = "AAAAGGZ0eXBtcDQy"; const c = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; while (s.length < n) s += c[(s.length * 7) % 64]; return s.slice(0, n); };
  for (const [n, mime] of [[2000, "audio/mp4"], [20000, "audio/mp4"], [50000, "audio/mp4;codecs=mp4a.40.2"], [100000, "audio/webm;codecs=opus"], [170000, "audio/mp4"]]) {
    await assertSucceeds(send(db, "uA", "uB", { type: "voice", audio: `data:${mime};base64,${b64(n)}`, dur: 5, bars: "0123456789", from: "uA", to: "uB", at: serverTimestamp() }).b.commit());
    await sleep(700);
  }
});
await t("메시지는 지울 수도 고칠 수도 없어요 (받은 선물 금액 수정 포함)", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/m1"), { ...text("uA", "uB"), at: Timestamp.now() });
    await setDoc(doc(s, "chats/uA_uB/messages/g1"), { type: "gift", amount: 300, from: "uA", to: "uB", at: Timestamp.now(), done: false });
  });
  const a = pw("uA", "alice");
  await assertFails(updateDoc(doc(a, "chats/uA_uB/messages/m1"), { text: "수정" }));
  await assertFails(updateDoc(doc(a, "chats/uA_uB/messages/g1"), { amount: 99999999 }));
  await assertFails(updateDoc(doc(pw("uB", "bob"), "chats/uA_uB/messages/g1"), { amount: 99999999, done: true }));
});
await t("남의 대화는 읽을 수 없어요 / 메시지를 읽을 때는 60개까지만", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "profiles/uC"), { id: "carol", name: "박지민", photo: "" });
  });
  await assertFails(getDoc(doc(pw("uC", "carol"), "chats/uA_uB")));
  await assertFails(getDocs(query(collection(pw("uC", "carol"), "chats/uA_uB/messages"), limit(10))));
  const a = pw("uA", "alice");
  await assertSucceeds(getDocs(query(collection(a, "chats/uA_uB/messages"), orderBy("at", "desc"), limit(40))));
  await assertFails(getDocs(collection(a, "chats/uA_uB/messages")));
  await assertSucceeds(getDocs(query(collection(a, "chats"), where("members", "array-contains", "uA"), limit(50))));
});
await t("읽음 표시는 내 칸만", async () => {
  await seed(seedBase);
  await assertSucceeds(updateDoc(doc(pw("uA", "alice"), "chats/uA_uB"), { "reads.uA": serverTimestamp() }));
  await assertFails(updateDoc(doc(pw("uA", "alice"), "chats/uA_uB"), { "reads.uB": serverTimestamp() }));
  await assertFails(updateDoc(doc(pw("uA", "alice"), "chats/uA_uB"), { members: ["uA", "uZ"] }));
});

console.log("\n[투표]");
await t("투표: 내 표만, 선택지 안에서만 (남의 표 바꾸기·범위 밖·글 고치기 막힘)", async () => {
  await seed(async (s) => {
    await seedBase(s);
    await setDoc(doc(s, "chats/uA_uB/messages/p1"), { type: "poll", from: "uA", to: "uB", at: Timestamp.now(), poll: { q: "점심?", options: [{ t: "김밥", img: "" }, { t: "라면", img: "" }] }, votes: { uA: 0 } });
  });
  const b = pw("uB", "bob");
  await assertSucceeds(updateDoc(doc(b, "chats/uA_uB/messages/p1"), { "votes.uB": 1 }));
  await assertFails(updateDoc(doc(b, "chats/uA_uB/messages/p1"), { "votes.uA": 1 })); // 남의 표
  await assertFails(updateDoc(doc(b, "chats/uA_uB/messages/p1"), { "votes.uB": 5 })); // 범위 밖
  await assertFails(updateDoc(doc(b, "chats/uA_uB/messages/p1"), { "votes.uB": -1 }));
  await assertFails(updateDoc(doc(b, "chats/uA_uB/messages/p1"), { poll: { q: "바꿈", options: [{ t: "a", img: "" }, { t: "b", img: "" }] } }));
});
await t("투표 만들기: 선택지는 2~4개, 글이나 사진이 있어야 해요", async () => {
  await seed(seedBase);
  const db = pw("uA", "alice");
  const poll = (options) => ({ type: "poll", from: "uA", to: "uB", at: serverTimestamp(), poll: { q: "뭐 먹을까?", options }, votes: {} });
  await assertFails(send(db, "uA", "uB", poll([{ t: "하나", img: "" }])).b.commit());
  await sleep(650);
  await assertFails(send(db, "uA", "uB", poll([{ t: "", img: "" }, { t: "둘", img: "" }])).b.commit());
  await sleep(650);
  await assertSucceeds(send(db, "uA", "uB", poll([{ t: "김밥", img: "" }, { t: "", img: JPEG }])).b.commit());
});

console.log("\n[랭킹]");
await t("랭킹: 내 지갑 잔액과 같은 값만, 남의 것·부풀린 값·다른 이름은 막혀요", async () => {
  await seed(seedBase);
  const a = pw("uA", "alice");
  const rk = (n) => doc(a, "ranks/" + n);
  await assertSucceeds(setDoc(rk("uA"), { id: "alice", name: "김철수", bal: 1250000, at: serverTimestamp() }));
  await assertFails(setDoc(rk("uB"), { id: "bob", name: "이영희", bal: 1250000, at: serverTimestamp() })); // 남의 것
  await seed((d) => setDoc(doc(d, "ranks/uA"), { id: "alice", name: "김철수", bal: 1250000, at: EPOCH }));
  await assertFails(setDoc(rk("uA"), { id: "alice", name: "김철수", bal: 99999999, at: serverTimestamp() })); // 부풀림
  await assertFails(setDoc(rk("uA"), { id: "alice", name: "대통령", bal: 1250000, at: serverTimestamp() })); // 다른 이름
  await assertFails(setDoc(rk("uA"), { id: "bob", name: "김철수", bal: 1250000, at: serverTimestamp() })); // 다른 아이디
  await assertFails(setDoc(rk("uA"), { id: "alice", name: "김철수", bal: 1250000, at: Timestamp.fromMillis(1) })); // 시간 조작
  await assertFails(setDoc(rk("uA"), { id: "alice", name: "김철수", bal: 1250000, extra: 1, at: serverTimestamp() }));
  await assertSucceeds(setDoc(rk("uA"), { id: "alice", name: "김철수", bal: 1250000, at: serverTimestamp() })); // 지난 기록이 오래됨 → 갱신 가능
});
await t("랭킹: 너무 자주 갱신 못 하고, 지갑 값이 바뀌면 그 값으로 갱신돼요, 목록은 50명까지", async () => {
  await seed(seedBase);
  await seed((d) => setDoc(doc(d, "ranks/uA"), { id: "alice", name: "김철수", bal: 1250000, at: Timestamp.fromMillis(Date.now() - 5000) }));
  const a = pw("uA", "alice");
  await assertFails(setDoc(doc(a, "ranks/uA"), { id: "alice", name: "김철수", bal: 1250000, at: serverTimestamp() })); // 5초 전에 썼음
  await assertSucceeds(getDocs(query(collection(a, "ranks"), orderBy("bal", "desc"), limit(50))));
  await assertFails(getDocs(query(collection(a, "ranks"), orderBy("bal", "desc"), limit(51))));
  await assertFails(getDocs(collection(a, "ranks")));
  await assertFails(deleteDoc(doc(a, "ranks/uA")));
  await assertFails(getDoc(doc(anon(), "ranks/uA")));
});

console.log("\n[회사]");
const foundBatch = (db, uid, { name = "내 회사", logo = "", cost = 10, kind = "food", open = 0, staff = 0, cid = "co" + Math.random().toString(36).slice(2, 9), extra = {} } = {}) => {
  const b = writeBatch(db);
  b.set(doc(db, "companies/" + cid), { name, logo, kind, products: [], open, staff, owner: uid, at: serverTimestamp(), ...extra });
  b.update(doc(db, "wallets/" + uid), { bal: increment(-cost), wt: serverTimestamp(), op: { kind: "found", cid } });
  return b;
};
await t("창업: 회사 문서와 정확히 10 토큰이 빠지는 지갑 쓰기가 한 묶음일 때만 돼요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "wallets/uA"), { bal: 100, rate: 0, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "init" } }); });
  const a = pw("uA", "alice");
  await assertFails(setDoc(doc(a, "companies/uA"), { name: "공짜", logo: "", products: [], at: serverTimestamp() })); // 돈 안 내고
  await assertFails(foundBatch(a, "uA", { cost: 9 }).commit());
  await assertFails(foundBatch(a, "uA", { cost: 11 }).commit());
  await assertFails(foundBatch(a, "uA", { cost: 0 }).commit());
  await assertFails(updateDoc(doc(a, "wallets/uA"), { bal: increment(-10), wt: serverTimestamp(), op: { kind: "found" } })); // 회사 없이 돈만
  await assertFails(foundBatch(pw("uB", "bob"), "uA").commit()); // 남의 회사
  await assertSucceeds(foundBatch(a, "uA", { cid: "uA" }).commit());
  await sleep(2100);
  await assertFails(foundBatch(a, "uA", { cid: "uA" }).commit()); // 같은 번호의 회사는 또 못 만들어요
  await sleep(2100);
  await assertSucceeds(foundBatch(a, "uA").commit()); // 회사는 여러 개 만들 수 있어요 (10 토큰 더)
});
await t("회사 이름·마크·여분의 값은 검사해요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "wallets/uA"), { bal: 100, rate: 0, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "init" } }); });
  const a = pw("uA", "alice");
  await assertFails(foundBatch(a, "uA", { name: "<b>해킹</b>" }).commit());
  await assertFails(foundBatch(a, "uA", { name: "" }).commit());
  await assertFails(foundBatch(a, "uA", { name: "가".repeat(21) }).commit());
  await assertFails(foundBatch(a, "uA", { logo: "https://evil.example/x.png" }).commit());
  await assertFails(foundBatch(a, "uA", { extra: { owner: "uB" } }).commit());
  await assertFails(foundBatch(a, "uA", { kind: "bank" }).commit()); // 모르는 회사 종류
  await assertFails(foundBatch(a, "uA", { open: 1 }).commit()); // 처음부터 모집 중일 수 없어요
  await assertFails(foundBatch(a, "uA", { staff: 1 }).commit()); // 처음부터 직원이 있을 수 없어요
  await assertFails(foundBatch(a, "uA", { extra: { cap: 999 } }).commit()); // 시가총액은 따로 적지 않아요
  await assertSucceeds(foundBatch(a, "uA", { name: "Good 회사 1", logo: JPEG, kind: "ai" }).commit());
});
console.log("\n[사업 상품]");
const coSeed = (over = {}) => seed(async (d) => { await seedBase(d); await setDoc(doc(d, "companies/uA"), { name: "내 회사", logo: "", kind: "food", products: [], open: 0, staff: 0, at: EPOCH, ...over }); });
const pid = () => "p" + Math.random().toString(36).slice(2, 10);
const pdoc = (over = {}) => ({ owner: "uA", cat: "food", group: "water", item: "water", name: "생수 500ml", shape: 1, cap: 3, capColor: 5, color: -1, costCents: 500, priceCents: 1000, paused: false, active: true, at: serverTimestamp(), ...over });
// 컴퓨터·인공지능 상품 (뚜껑 칸이 없어요)
const tdoc = (cat, item) => ({ owner: "uA", cat, group: cat, item, name: "상품", shape: 0, color: -1, costCents: 500, priceCents: 1000, paused: false, active: true, at: serverTimestamp() });
await t("상품은 회사가 있고 내 회사일 때만 만들 수 있어요", async () => {
  await seed(seedBase);
  await assertFails(setDoc(doc(pw("uC", "carol"), "companies/uC/products/" + pid()), pdoc({ owner: "uC" }))); // 회사가 없어요
  await coSeed();
  await assertSucceeds(setDoc(doc(pw("uA", "alice"), "companies/uA/products/" + pid()), pdoc()));
  await assertFails(setDoc(doc(pw("uA", "alice"), "companies/uA/products/" + pid()), pdoc({ owner: "uB" }))); // 남의 이름으로
  await assertFails(setDoc(doc(pw("uB", "bob"), "companies/uA/products/" + pid()), pdoc({ owner: "uB" }))); // 남의 회사에
});
await t("상품 종류·모양·색·뚜껑은 정해진 범위와 짝만 받아요", async () => {
  await coSeed();
  const a = pw("uA", "alice");
  const ok = (over) => assertSucceeds(setDoc(doc(a, "companies/uA/products/" + pid()), pdoc(over)));
  const bad = (over) => assertFails(setDoc(doc(a, "companies/uA/products/" + pid()), pdoc(over)));
  await bad({ cat: "pc" });
  await bad({ item: "bomb", group: "water" });
  await bad({ item: "jelly" }); // 물 종류(group)와 안 맞아요
  await bad({ group: "snack", item: "water" });
  await bad({ shape: 50 });
  await bad({ shape: -1 });
  await bad({ color: 50 });
  await bad({ color: -2 });
  await bad({ cap: 50 });
  await bad({ item: "jelly", group: "snack", cap: 3, capColor: 5 }); // 뚜껑은 물에만
  await bad({ item: "coffee", group: "energy", content: 9 });
  await ok({ color: -1 });
  await ok({ shape: 49, cap: 0, capColor: -1 });
  await assertSucceeds(setDoc(doc(a, "companies/uA/products/" + pid()), { owner: "uA", cat: "food", group: "energy", item: "coffee", name: "커피 · 모카", shape: 3, color: 7, content: 5, costCents: 40, priceCents: 80, paused: false, active: true, at: serverTimestamp() }));
});
await t("이름·가격·원가·시간은 정해진 값만 받아요", async () => {
  await coSeed();
  const a = pw("uA", "alice");
  const bad = (over) => assertFails(setDoc(doc(a, "companies/uA/products/" + pid()), pdoc(over)));
  await bad({ name: "<b>x</b>" });
  await bad({ name: "" });
  await bad({ name: "가".repeat(31) });
  await bad({ priceCents: 0 });
  await bad({ costCents: 0 });
  await bad({ costCents: 0.5 }); // 센트는 정수로만 (0.5 토큰은 50으로 보내요)
  await bad({ priceCents: "10" });
  await bad({ priceCents: 1.5 });
  await bad({ priceCents: 100000000 });
  await bad({ costCents: 1000000 });
  await bad({ cost: 5, price: 10 }); // 예전 토큰 단위 필드는 더 못 써요
  await bad({ paused: true }); // 만들 때는 멈춘 상태가 아니에요
  await bad({ paused: "no" });
  await bad({ active: false });
  await bad({ at: Timestamp.fromMillis(1) });
  await bad({ extra: 1 });
  await assertSucceeds(setDoc(doc(a, "companies/uA/products/" + pid()), pdoc({ name: "가".repeat(30), priceCents: 99999999, costCents: 999999 })));
  await assertSucceeds(setDoc(doc(a, "companies/uA/products/" + pid()), pdoc({ costCents: 50, priceCents: 1 }))); // 원가 0.5 토큰, 가격 0.01 토큰
});
await t("이름 바꾸기·판매 멈춤·판매 종료만 하고, 값을 바꾸거나 지우지는 못해요", async () => {
  await coSeed();
  const id = pid();
  await seed((d) => setDoc(doc(d, "companies/uA/products/" + id), pdoc({ at: EPOCH })));
  const ref = doc(pw("uA", "alice"), "companies/uA/products/" + id);
  const other = doc(pw("uB", "bob"), "companies/uA/products/" + id);
  // 이름 바꾸기: 만들 때와 같은 글자 규칙
  await assertFails(updateDoc(ref, { name: "<b>x</b>" }));
  await assertFails(updateDoc(ref, { name: "" }));
  await assertFails(updateDoc(ref, { name: "가".repeat(31) }));
  await assertFails(updateDoc(ref, { name: "생수 500ml" })); // 그대로면 바꾼 게 아니에요
  await assertSucceeds(updateDoc(ref, { name: "새 이름" }));
  // 멈춤·다시 시작: paused만 바꿔요
  await assertFails(updateDoc(ref, { paused: "yes" }));
  await assertFails(updateDoc(ref, { paused: false })); // 이미 멈춘 게 아니에요
  await assertFails(updateDoc(ref, { paused: true, name: "같이" })); // 두 가지를 한 번에는 안 돼요
  await assertFails(updateDoc(other, { paused: true })); // 남의 상품은 못 멈춰요
  await assertSucceeds(updateDoc(ref, { paused: true }));
  await assertFails(updateDoc(ref, { paused: true })); // 이미 멈춘 상태예요
  await assertSucceeds(updateDoc(ref, { paused: false }));
  // 가격·원가·모양은 바꿀 수 없어요
  await assertFails(updateDoc(ref, { priceCents: 1 }));
  await assertFails(updateDoc(ref, { costCents: 1 }));
  await assertFails(updateDoc(ref, { shape: 2 }));
  await assertFails(updateDoc(other, { active: false }));
  await assertFails(deleteDoc(ref));
  // 판매 종료: active를 false로만 (되돌릴 수 없어요)
  await assertSucceeds(updateDoc(ref, { active: false }));
  await assertFails(updateDoc(ref, { name: "다시" }));
  await assertFails(updateDoc(ref, { paused: true }));
  await assertFails(updateDoc(ref, { active: true }));
});
await t("예전 토큰 단위 상품도 멈추거나 끌 수 있어요", async () => {
  await coSeed();
  const id = pid();
  await seed((d) => setDoc(doc(d, "companies/uA/products/" + id), { owner: "uA", cat: "food", group: "water", item: "water", name: "옛 생수", shape: 1, cap: 3, capColor: 5, color: -1, cost: 5, price: 10, active: true, at: EPOCH }));
  const ref = doc(pw("uA", "alice"), "companies/uA/products/" + id);
  await assertSucceeds(updateDoc(ref, { paused: true }));
  await assertSucceeds(updateDoc(ref, { active: false }));
});
await t("상품은 로그인한 사람이 보고, 목록은 50개까지 읽어요", async () => {
  await coSeed();
  await assertSucceeds(getDoc(doc(pw("uB", "bob"), "companies/uA/products/" + pid())));
  await assertFails(getDoc(doc(anon(), "companies/uA/products/x")));
  await assertSucceeds(getDocs(query(collection(pw("uB", "bob"), "companies/uA/products"), where("active", "==", true), limit(50))));
  await assertFails(getDocs(query(collection(pw("uB", "bob"), "companies/uA/products"), where("active", "==", true), limit(51))));
  await assertFails(getDocs(collection(pw("uB", "bob"), "companies/uA/products")));
});
await t("예전 상품 목록(products)은 더 이상 바꿀 수 없어요", async () => {
  await coSeed();
  await assertFails(updateDoc(doc(pw("uA", "alice"), "companies/uA"), { products: ["water"] }));
});

console.log("\n[취업]");
const coRef = (db, uid = "uA") => doc(db, "companies/" + uid);
const jobFields = (kind = "food", cid = "uA") => ({ cid, kind, at: serverTimestamp() });
const joinBatch = (db, uid, { cid = "uA", kind = "food", dOpen = -1, dStaff = 1 } = {}) => {
  const b = writeBatch(db);
  b.set(doc(db, "jobs/" + uid), jobFields(kind, cid));
  b.update(coRef(db, cid), { open: increment(dOpen), staff: increment(dStaff) });
  return b;
};
const quitBatch = (db, uid, { cid = "uA", dStaff = -1 } = {}) => {
  const b = writeBatch(db);
  b.delete(doc(db, "jobs/" + uid));
  b.update(coRef(db, cid), { staff: increment(dStaff) });
  return b;
};
const opened = async (db, cid = "uA") => {
  const s = await getDoc(coRef(db, cid));
  return [s.data().open ?? 0, s.data().staff ?? 0];
};
const same = (a, b) => { if (a !== b) throw new Error(`기대 ${b}, 실제 ${a}`); };
await t("사장은 채용 공고 숫자를 정한 수로 맞춰요: 0명 이상이면 몇 명이든, 줄이기도 돼요", async () => {
  await coSeed({ open: 0 });
  const alice = pw("uA", "alice");
  await assertSucceeds(updateDoc(coRef(alice), { open: 100 })); // 100명으로 맞추기
  await assertSucceeds(updateDoc(coRef(alice), { open: 90 })); // 90명으로 줄이기
  await assertFails(updateDoc(coRef(alice), { open: -1 })); // 음수는 안 돼요
  await assertFails(updateDoc(coRef(alice), { open: "5" })); // 숫자가 아니면 안 돼요
  await assertFails(updateDoc(coRef(alice), { open: 90, staff: 5 })); // 직원 수는 사장이 못 바꿔요
  await assertFails(updateDoc(coRef(alice), { open: 91, name: "바뀐 이름" }));
  await assertFails(updateDoc(coRef(pw("uB", "bob")), { open: 1 })); // 남의 회사 모집은 못 맞춰요
});
await t("입사: 일자리 기록과 모집·직원 수가 같은 묶음에서 함께 바뀔 때만 돼요", async () => {
  await coSeed({ open: 2 });
  const bob = pw("uB", "bob");
  await assertFails(setDoc(doc(bob, "jobs/uB"), jobFields())); // 기록만 만들어요
  await assertFails(updateDoc(coRef(bob), { open: increment(-1), staff: increment(1) })); // 기록 없이 인원만 바꿔요
  await assertFails(joinBatch(bob, "uB", { kind: "ai" }).commit()); // 회사 종류가 달라요
  await assertFails(joinBatch(bob, "uB", { dStaff: 2 }).commit()); // 직원을 두 명 늘려요
  await assertFails(joinBatch(bob, "uB", { dOpen: -2 }).commit()); // 모집을 두 명 줄여요
  await assertFails(joinBatch(pw("uA", "alice"), "uA").commit()); // 사장이 자기 회사에
  await assertSucceeds(joinBatch(bob, "uB").commit());
  const [o, s] = await opened(bob);
  same(o, 1);
  same(s, 1);
  await assertFails(joinBatch(bob, "uB").commit()); // 두 번 들어갈 수는 없어요
});
await t("입사 지원: 모집 0명, 이미 다니는 곳이 있음. 사장도 다른 회사에는 다닐 수 있어요", async () => {
  await coSeed({ open: 0 }); // 앨리스 회사 (모집 0명)
  await seed((d) => setDoc(doc(d, "companies/uC"), { name: "캐럴 회사", logo: "", kind: "food", products: [], open: 1, staff: 0, at: EPOCH })); // 캐럴 회사 (모집 1명)
  await assertFails(joinBatch(pw("uB", "bob"), "uB", { cid: "uA" }).commit()); // 모집 0명
  await seed((d) => updateDoc(doc(d, "companies/uA"), { open: 1 }));
  await assertSucceeds(joinBatch(pw("uA", "alice"), "uA", { cid: "uC" }).commit()); // 사장도 다른 회사에 다닐 수 있어요
  await assertSucceeds(joinBatch(pw("uB", "bob"), "uB", { cid: "uA" }).commit());
  await seed((d) => updateDoc(doc(d, "companies/uC"), { open: 1 }));
  await assertFails(joinBatch(pw("uB", "bob"), "uB", { cid: "uC" }).commit()); // 이미 다니는 곳이 있어요
});
await t("퇴사: 일자리 기록을 지우면서 직원 수가 1명 줄 때만 돼요", async () => {
  await coSeed({ open: 2 });
  const bob = pw("uB", "bob");
  await assertSucceeds(joinBatch(bob, "uB").commit());
  await assertFails(deleteDoc(doc(bob, "jobs/uB"))); // 기록만 지워요
  await assertFails(updateDoc(coRef(bob), { staff: increment(-1) })); // 직원 수만 줄여요
  await assertFails(quitBatch(bob, "uB", { dStaff: -2 }).commit()); // 두 명 줄여요
  await assertFails(quitBatch(pw("uC", "carol"), "uB").commit()); // 남의 기록을 지워요
  await assertSucceeds(quitBatch(bob, "uB").commit());
  const [o, s] = await opened(bob);
  same(o, 1);
  same(s, 0);
});
await t("퇴사: 직원 수가 0명인데 기록만 남아 있으면 줄일 수 없어요", async () => {
  await coSeed({ open: 2 });
  await seed((d) => setDoc(doc(d, "jobs/uB"), jobFields()));
  await assertFails(quitBatch(pw("uB", "bob"), "uB").commit());
});
await t("일자리 기록은 나만 보고, 고칠 수는 없어요", async () => {
  await coSeed({ open: 2 });
  await assertSucceeds(joinBatch(pw("uB", "bob"), "uB").commit());
  await assertSucceeds(getDoc(doc(pw("uB", "bob"), "jobs/uB")));
  await assertSucceeds(getDoc(doc(pw("uA", "alice"), "jobs/uB"))); // 그 회사 사장은 직원 기록을 봐요
  await assertFails(getDoc(doc(pw("uC", "carol"), "jobs/uB"))); // 남은 못 봐요
  await assertFails(getDoc(doc(anon(), "jobs/uB")));
  await assertFails(updateDoc(doc(pw("uB", "bob"), "jobs/uB"), { kind: "ai" }));
});
await t("직원 관리: 사장이 직원 목록을 읽고 임금을 정해요. 해고는 직원 수와 함께, 직원은 임금 받기·일한 횟수만 올려요", async () => {
  await coSeed({ open: 2 });
  const alice = pw("uA", "alice"), bob = pw("uB", "bob"), carol = pw("uC", "carol");
  await assertSucceeds(joinBatch(bob, "uB").commit());
  await assertSucceeds(getDocs(query(collection(alice, "jobs"), where("cid", "==", "uA"), limit(50))));
  await assertFails(getDocs(query(collection(carol, "jobs"), where("cid", "==", "uA"), limit(50)))); // 사장이 아니면 목록을 못 읽어요
  await assertFails(getDocs(query(collection(alice, "jobs"), where("cid", "==", "uA"), limit(51))));
  await assertSucceeds(updateDoc(doc(alice, "jobs/uB"), { wage: 3 }));
  await assertFails(updateDoc(doc(alice, "jobs/uB"), { wage: -1 }));
  await assertFails(updateDoc(doc(alice, "jobs/uB"), { wage: 1.5 }));
  await assertFails(updateDoc(doc(alice, "jobs/uB"), { wage: 2000000 }));
  await assertFails(updateDoc(doc(bob, "jobs/uB"), { wage: 99999 })); // 직원이 자기 임금을 못 올려요
  await assertFails(updateDoc(doc(carol, "jobs/uB"), { wage: 1 }));
  await assertSucceeds(updateDoc(doc(bob, "jobs/uB"), { n: 25, seen: serverTimestamp() })); // 일한 횟수
  await assertFails(updateDoc(doc(bob, "jobs/uB"), { n: 30, seen: serverTimestamp() })); // 1분 안에 또
  await assertFails(updateDoc(doc(bob, "jobs/uB"), { n: 5, seen: serverTimestamp() })); // 줄일 수 없어요
  // 해고
  const fire = (db, uid, dStaff = -1, fired = uid) => {
    const b = writeBatch(db);
    b.delete(doc(db, "jobs/" + uid));
    b.update(coRef(db), { staff: increment(dStaff), fired });
    return b;
  };
  await assertFails(deleteDoc(doc(alice, "jobs/uB"))); // 기록만 지워요
  await assertFails(fire(carol, "uB").commit()); // 사장이 아니에요
  await assertFails(fire(alice, "uB", -2).commit()); // 두 명 줄여요
  await assertFails(fire(alice, "uB", -1, "uX").commit()); // 다른 사람을 적어요
  await assertSucceeds(fire(alice, "uB").commit());
  const [, st] = await opened(alice);
  same(st, 0);
});
await t("임금 받기: 정수 시간만큼만, 임금 × 시간이 급여 금고에서 지갑으로 같은 묶음에서 옮겨져요. 급여 금고는 사장이 채워요", async () => {
  await coSeed({ open: 2, pay: 100000 });
  const atMs = Math.floor((Date.now() - 5 * 3600e3) / 3600e3) * 3600e3;
  await seed(async (d) => {
    await setDoc(doc(d, "jobs/uB"), { cid: "uA", kind: "food", at: Timestamp.fromMillis(atMs), wage: 3 });
    await setDoc(doc(d, "wallets/uB"), { bal: 100, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } });
  });
  const bob = pw("uB", "bob");
  const claim = (hours, { amt = 3 * hours, payOut = amt * 100, paid = atMs + hours * 3600e3, kind = "wage", cid = "uA" } = {}) => {
    const b = writeBatch(bob);
    b.update(doc(bob, "jobs/uB"), { paidAt: Timestamp.fromMillis(paid) });
    b.update(doc(bob, "wallets/uB"), { bal: increment(amt), wt: serverTimestamp(), op: { kind, cid, amt } });
    b.update(coRef(bob), { pay: increment(-payOut) });
    return b;
  };
  await assertFails(claim(2, { amt: 7 }).commit()); // 임금 × 시간이 아니에요
  await assertFails(claim(2, { payOut: 100 }).commit()); // 급여 금고가 다르게 줄어요
  await assertFails(claim(2, { paid: atMs + 2 * 3600e3 + 1000 }).commit()); // 정수 시간이 아니에요
  await assertFails(claim(9).commit()); // 아직 오지 않은 시간이에요
  await assertFails(claim(2, { kind: "claim" }).commit());
  await assertFails(claim(2, { cid: "uC" }).commit());
  await assertSucceeds(claim(2).commit());
  const w = await getDoc(doc(bob, "wallets/uB"));
  same(w.data().bal, 106);
  await sleep(2100);
  await assertSucceeds(claim(1, { paid: atMs + 3 * 3600e3 }).commit()); // 이어서 한 시간 더
  await sleep(2100);
  await assertFails(claim(1, { paid: atMs + 3 * 3600e3 }).commit()); // 같은 시간을 두 번 받을 수 없어요
  await assertFails(updateDoc(doc(bob, "jobs/uB"), { paidAt: Timestamp.fromMillis(atMs + 4 * 3600e3) })); // 기록만 올려요
  await assertFails(updateDoc(coRef(bob), { pay: increment(-300) })); // 급여 금고만 줄여요
  await seed((d) => updateDoc(doc(d, "jobs/uB"), { wage: 0 }));
  await assertFails(claim(1, { paid: atMs + 4 * 3600e3 }).commit()); // 임금이 0이에요
  // 급여 금고 채우기: 사장만, 지갑 토큰이 그만큼 빠질 때만
  const alice = pw("uA", "alice");
  await seed((d) => setDoc(doc(d, "wallets/uA"), { bal: 500, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } }));
  const fund = (db, { amt = 50, pay = amt * 100, uid = "uA" } = {}) => {
    const b = writeBatch(db);
    b.update(doc(db, "wallets/" + uid), { bal: increment(-amt), wt: serverTimestamp(), op: { kind: "payfund", cid: "uA", amt } });
    b.update(coRef(db), { pay: increment(pay) });
    return b;
  };
  await assertFails(fund(alice, { pay: 9999 }).commit()); // 금고가 다르게 늘어요
  await assertFails(updateDoc(coRef(alice), { pay: increment(5000) })); // 지갑 없이 늘려요
  await assertSucceeds(fund(alice).commit());
  const c = await getDoc(coRef(alice));

});
await t("회사 이름과 마크는 사장이 바꾸고, 길이와 사진 규칙을 지켜야 해요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await assertSucceeds(updateDoc(coRef(alice), { name: "새 이름" }));
  await assertSucceeds(updateDoc(coRef(alice), { logo: "data:image/jpeg;base64,AAAA" }));
  await assertSucceeds(updateDoc(coRef(alice), { name: "다시", logo: "" }));
  await assertFails(updateDoc(coRef(alice), { name: "" }));
  await assertFails(updateDoc(coRef(alice), { name: "가".repeat(21) }));
  await assertFails(updateDoc(coRef(alice), { name: "<b>x</b>" }));
  await assertFails(updateDoc(coRef(alice), { logo: "http://x.com/a.png" }));
  await assertFails(updateDoc(coRef(alice), { name: "새 이름", open: 5 })); // 이름과 다른 칸을 함께는 안 돼요
  await assertFails(updateDoc(coRef(bob), { name: "도둑" }));
});
await t("회사 목록은 최근 50곳, 이름 찾기는 20곳까지만 읽어요", async () => {
  await coSeed();
  const bob = pw("uB", "bob");
  await assertSucceeds(getDocs(query(collection(bob, "companies"), orderBy("at", "desc"), limit(50))));
  await assertFails(getDocs(query(collection(bob, "companies"), orderBy("at", "desc"), limit(51))));
  await assertSucceeds(getDocs(query(collection(bob, "companies"), orderBy("name"), where("name", ">=", "내"), where("name", "<=", "내"), limit(20))));
  await assertFails(getDocs(collection(bob, "companies")));
  await assertFails(getDocs(query(collection(anon(), "companies"), orderBy("at", "desc"), limit(10))));
});
await t("예전에 만든 회사(종류·모집 값이 없어요)도 모집하고 입사를 받아요", async () => {
  await seed((d) => setDoc(doc(d, "companies/uA"), { name: "옛 회사", logo: "", products: [], at: EPOCH }));
  await assertSucceeds(updateDoc(coRef(pw("uA", "alice")), { open: increment(2) }));
  await assertSucceeds(joinBatch(pw("uB", "bob"), "uB", { kind: "food" }).commit());
  const [o, s] = await opened(pw("uB", "bob"));
  same(o, 1);
  same(s, 1);
});

console.log("\n[여러 회사]");
await t("회사를 여러 개 만들고, 회사마다 사장·상품·모집·업종이 따로 있어요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "wallets/uA"), { bal: 100, rate: 0, t: Timestamp.fromMillis(Date.now() - 7200e3), wt: EPOCH, op: { kind: "init" } }); });
  const a = pw("uA", "alice");
  const bob = pw("uB", "bob");
  await assertSucceeds(foundBatch(a, "uA", { cid: "c1" }).commit());
  await sleep(2100);
  await assertSucceeds(foundBatch(a, "uA", { cid: "c2", kind: "pc" }).commit());
  await sleep(2100);
  await assertFails(foundBatch(a, "uA", { cid: "c2" }).commit()); // 같은 번호의 회사는 또 못 만들어요
  await assertSucceeds(updateDoc(doc(a, "companies/c2"), { open: increment(3) })); // 사장 모집
  await assertFails(updateDoc(doc(bob, "companies/c2"), { kind: "food", kindSet: true })); // 남의 회사 업종은 못 정해요
  await assertFails(updateDoc(doc(a, "companies/c2"), { kind: "bank", kindSet: true })); // 모르는 업종은 안 돼요
  await assertFails(updateDoc(doc(a, "companies/c2"), { kind: "ai" })); // 정했다는 표시 없이는 안 돼요
  await assertSucceeds(updateDoc(doc(a, "companies/c2"), { kind: "ai", kindSet: true })); // 처음 한 번 정하기
  await assertFails(updateDoc(doc(a, "companies/c2"), { kind: "nuclear", kindSet: true })); // 정한 뒤에는 못 바꿔요
  await assertSucceeds(updateDoc(doc(a, "companies/c2"), { name: "바뀐 이름" })); // 이름은 사장이 바꿔요
  await assertFails(setDoc(doc(a, "companies/c2/products/" + pid()), pdoc({ owner: "uA" }))); // 인공지능 회사는 식품을 못 팔아요
  await assertSucceeds(setDoc(doc(a, "companies/c2/products/" + pid()), tdoc("ai", "chatbot"))); // 인공지능 회사는 인공지능 상품
  await assertFails(setDoc(doc(a, "companies/c2/products/" + pid()), tdoc("pc", "laptop"))); // 다른 업종 상품은 안 돼요
  await assertFails(updateDoc(doc(a, "companies/c2"), { kind: "food", kindSet: true })); // 인공지능 회사가 식품 회사로 바꿀 수 없어요
  await assertFails(setDoc(doc(bob, "companies/c2/products/" + pid()), pdoc({ owner: "uB" }))); // 남의 회사에 상품은 못 만들어요
  await assertFails(joinBatch(a, "uA", { cid: "c2", kind: "ai" }).commit()); // 내 회사에는 지원할 수 없어요
  await assertSucceeds(joinBatch(bob, "uB", { cid: "c2", kind: "ai" }).commit()); // 남의 회사에는 지원할 수 있어요
  const [o, s] = await opened(bob, "c2");
  same(o, 2);
  same(s, 1);
});

console.log("\n[연구실]");
const labRef = (db, cid = "uA") => doc(db, "companies/" + cid + "/lab/main");
const labFields = (over = {}) => ({ nperf: 100, elec: 0, gen: null, cap: 0, spd: 0, pow: 0, rel: null, aiData: 0, aiScore: -1, cash: 0, price: 0, ...over });
const jobSeed = (db) => setDoc(doc(db, "jobs/uB"), { cid: "uA", kind: "nuclear", at: EPOCH });
const walletSeed = (uid, bal) => seed((d) => setDoc(doc(d, "wallets/" + uid), { bal, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } }));
const labSeed = (over = {}) => seed((d) => setDoc(doc(d, "companies/uA/lab/main"), labFields(over)));
// 지갑 쪽 묶음: 넣기(deposit)는 지갑 토큰이 빠지고, 빼기(withdraw)는 지갑에 토큰이 들어와요
const tokenBatch = (db, uid, kind, cid, amt) => {
  const b = writeBatch(db);
  b.update(doc(db, "wallets/" + uid), { bal: increment(kind === "deposit" ? -amt : amt), wt: serverTimestamp(), op: { kind, cid, amt } });
  return b;
};
await t("연구실: 사장과 그 회사 직원만 숫자를 올려요 (성능·용량·데이터는 줄일 수 없어요)", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob"), carol = pw("uC", "carol");
  await seed(jobSeed);
  await assertSucceeds(setDoc(labRef(alice), labFields()));
  await assertSucceeds(updateDoc(labRef(bob), { nperf: 120 })); // 직원: 핵연료 배합
  await assertSucceeds(updateDoc(labRef(bob), { cap: 6, spd: 3, pow: 2 })); // 직원: 컴퓨터 검사
  await assertSucceeds(updateDoc(labRef(bob), { aiData: 50 })); // 직원: 데이터 받기
  await assertFails(updateDoc(labRef(carol), { cap: 9 })); // 회사 밖 사람은 못 해요
  await assertFails(updateDoc(labRef(bob), { nperf: 110 })); // 성능은 줄일 수 없어요
  await assertFails(updateDoc(labRef(bob), { cap: 5 })); // 처리 용량도 줄일 수 없어요
  await assertFails(updateDoc(labRef(bob), { aiData: 10 })); // 데이터도 줄일 수 없어요
});
await t("연구실: 출시 값은 사장만, 출시 숫자는 지금 숫자와 같아야 해요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await labSeed({ cap: 6, spd: 4, pow: 2, aiData: 50, aiDev: 5 }); // 개발 점수 5 (학습 결과)
  await assertFails(updateDoc(labRef(bob), { rel: { cap: 6, spd: 4, pow: 2 } })); // 직원은 출시 못 해요
  await assertFails(updateDoc(labRef(alice), { rel: { cap: 7, spd: 4, pow: 2 } })); // 지금 숫자와 다르면 출시 못 해요
  await assertSucceeds(updateDoc(labRef(alice), { rel: { cap: 6, spd: 4, pow: 2 } })); // 출시
  await assertSucceeds(updateDoc(labRef(bob), { cap: 7 })); // 출시한 뒤에도 직원은 검사를 계속해요
  await assertFails(updateDoc(labRef(bob), { rel: null })); // 직원은 출시 값을 지울 수 없어요
  await assertFails(updateDoc(labRef(alice), { aiScore: 6 })); // 출시 점수는 지금 개발 점수(5)와 같아야 해요
  await assertSucceeds(updateDoc(labRef(alice), { aiScore: 5 })); // AI 출시
});
await t("연구실: 발전은 사장만 시작하고, 걸린 초만큼 토큰(1초 = 100센트)이 금고에서 나가요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await labSeed({ cash: 50000 });
  await assertFails(updateDoc(labRef(bob), { gen: { amt: 10, secs: 10, started: serverTimestamp() }, cash: 49000 })); // 직원은 시작 못 해요
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 10, secs: 10, started: serverTimestamp() } })); // 돈이 나가야 해요
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 10, secs: 10, started: serverTimestamp() }, cash: 49500 })); // 10초는 1000센트
  await assertSucceeds(updateDoc(labRef(alice), { gen: { amt: 10, secs: 10, started: serverTimestamp() }, cash: 49000 })); // 발전 시작
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 1, secs: 1, started: serverTimestamp() }, cash: 48900 })); // 이미 발전 중이면 또 시작 못 해요
});
await t("연구실: 성능이 높을수록 적은 돈으로 빨리, 한 번에 최대 성능×10까지 만들어요", async () => {
  await coSeed();
  const alice = pw("uA", "alice");
  await labSeed({ cash: 1000000 });
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 2000, secs: 2000, started: serverTimestamp() }, cash: 800000 })); // 성능 100이면 한 번에 1000까지
  await assertSucceeds(updateDoc(labRef(alice), { nperf: 200 })); // 핵연료 성능을 올려요
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 2000, secs: 999, started: serverTimestamp() }, cash: 900100 })); // 시간이 맞아야 해요 (1000초)
  await assertFails(updateDoc(labRef(alice), { gen: { amt: 2000, secs: 1000, started: EPOCH }, cash: 900000 })); // 과거 시각으로 시작 못 해요
  await assertFails(updateDoc(labRef(alice), { elec: 5, gen: { amt: 2000, secs: 1000, started: serverTimestamp() }, cash: 900000 })); // 창고를 채우면서 시작 못 해요
  await assertSucceeds(updateDoc(labRef(alice), { gen: { amt: 2000, secs: 1000, started: serverTimestamp() }, cash: 900000 })); // 2000 전기, 1000초, 1000 토큰
});
await t("연구실: 창고 받기는 발전 시간이 지난 뒤에만, 발전량만큼 늘어요 (회사 사람 누구나)", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob"), carol = pw("uC", "carol");
  await seed(jobSeed);
  await labSeed({ cash: 100000 });
  await assertSucceeds(updateDoc(labRef(alice), { gen: { amt: 3, secs: 3, started: serverTimestamp() }, cash: 99700 })); // 3 전기는 3초, 300센트
  await assertFails(updateDoc(labRef(bob), { elec: 3, gen: null })); // 시간이 덜 지났어요
  await sleep(3500);
  await assertFails(updateDoc(labRef(carol), { elec: 3, gen: null })); // 회사 밖 사람은 못 받아요
  await assertFails(updateDoc(labRef(bob), { elec: 5, gen: null })); // 발전량과 다르면 안 돼요
  await assertFails(updateDoc(labRef(bob), { elec: 3 })); // 발전 기록을 지워야 해요
  await assertSucceeds(updateDoc(labRef(bob), { elec: 3, gen: null })); // 직원이 창고에 받아요 (돈은 그대로)
  await assertFails(updateDoc(labRef(alice), { elec: 9 })); // 발전 없이는 창고가 늘지 않아요
});
await t("연구실: 처음 만들 때 창고는 비어 있고, 금고는 사장이 지갑에서 넣은 만큼만 있어요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), carol = pw("uC", "carol");
  await walletSeed("uA", 100);
  await assertFails(setDoc(labRef(alice), labFields({ elec: 10 }))); // 창고는 비어 있어야 해요
  await assertFails(setDoc(labRef(alice), labFields({ cash: 500 }))); // 지갑에서 넣은 기록 없이 금고가 생길 수 없어요
  await assertFails(setDoc(labRef(alice), labFields({ gen: { amt: 1, secs: 1, started: serverTimestamp() } }))); // 처음부터 발전할 수 없어요
  await assertFails(setDoc(labRef(carol), labFields())); // 회사 밖 사람은 만들 수 없어요
  await assertSucceeds(setDoc(labRef(alice), labFields()));
});
await t("금고: 사장이 지갑 토큰을 넣고 빼요 (지갑과 금고가 같은 묶음에서 정확히 맞아야 해요)", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await walletSeed("uA", 100);
  await walletSeed("uB", 100);
  const b1 = tokenBatch(alice, "uA", "deposit", "uA", 30); // 30 토큰 → 금고 3000센트 (처음 만들면서)
  b1.set(labRef(alice), labFields({ cash: 3000 }));
  await assertSucceeds(b1.commit());
  await sleep(2100);
  const b2 = tokenBatch(alice, "uA", "deposit", "uA", 20); // 20 토큰 더 → 5000센트
  b2.update(labRef(alice), { cash: 5000 });
  await assertSucceeds(b2.commit());
  await sleep(2100);
  const bad = tokenBatch(alice, "uA", "deposit", "uA", 10); // 지갑은 10 빠졌는데 금고는 1500 늘었어요 → 안 돼요
  bad.update(labRef(alice), { cash: 6500 });
  await assertFails(bad.commit());
  const bobDep = tokenBatch(bob, "uB", "deposit", "uA", 10); // 직원은 넣을 수 없어요
  bobDep.update(labRef(bob), { cash: 6000 });
  await assertFails(bobDep.commit());
  const lone = tokenBatch(alice, "uA", "deposit", "uA", 10); // 지갑만 빠지고 금고는 그대로인 것도 안 돼요
  await assertFails(lone.commit());
  const w1 = tokenBatch(alice, "uA", "withdraw", "uA", 10); // 10 토큰 빼기 → 금고 4000센트, 지갑 +10
  w1.update(labRef(alice), { cash: 4000 });
  await assertSucceeds(w1.commit());
  await sleep(2100);
  const w2 = tokenBatch(alice, "uA", "withdraw", "uA", 100); // 금고보다 많이 빼면 안 돼요
  w2.update(labRef(alice), { cash: -96000 });
  await assertFails(w2.commit());
});
await t("단가: 사장만 정해요 (센트, 0 이상)", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await assertSucceeds(setDoc(labRef(alice), labFields()));
  await assertSucceeds(updateDoc(labRef(alice), { price: 300 })); // 3 토큰
  await assertFails(updateDoc(labRef(bob), { price: 500 })); // 직원은 단가를 못 정해요
  await assertFails(updateDoc(labRef(alice), { price: -1 }));
});

console.log("\n[사고팔기]");
const check = (m, c) => { if (!c) throw new Error("확인 실패: " + m); };
const compAt = (cid, kind, over = {}) => seed((d) => setDoc(doc(d, "companies/" + cid), { name: cid, logo: "", kind, owner: cid, products: [], open: 0, staff: 0, at: EPOCH, ...over }));
const labAt = (cid, over) => seed((d) => setDoc(doc(d, "companies/" + cid + "/lab/main"), labFields(over)));
const labRefOf = (db, cid) => doc(db, "companies/" + cid + "/lab/main");
const readLab = async (cid) => { let data; await env.withSecurityRulesDisabled(async (c) => { data = (await getDoc(doc(c.firestore(), "companies/" + cid + "/lab/main"))).data(); }); return data; };
// 한 묶음: 파는 쪽(seller)과 사는 쪽(buyer)이 함께 바뀌어요
const buyBatch = (db, o) => {
  const b = writeBatch(db);
  const soldRec = { to: o.buyer, kind: o.kind, n: o.n, total: o.total, at: o.at ?? serverTimestamp() };
  const boughtRec = { from: o.seller, kind: o.kind, n: o.n, total: o.total, at: o.at ?? serverTimestamp() };
  if (o.model) { Object.assign(soldRec, o.model); Object.assign(boughtRec, o.model); }
  const sUpd = { cash: o.sellerCash, sold: soldRec };
  if (o.sellerElec !== undefined) sUpd.elec = o.sellerElec;
  const bUpd = { cash: o.buyerCash, bought: boughtRec };
  if (o.buyerElec !== undefined) bUpd.elec = o.buyerElec;
  if (o.buyerPcN !== undefined) bUpd.pcN = o.buyerPcN;
  if (o.buyerPcM !== undefined) bUpd.pcM = o.buyerPcM;
  if (o.buyerAiH !== undefined) bUpd.aiH = o.buyerAiH;
  b.update(labRefOf(db, o.seller), sUpd);
  b.update(labRefOf(db, o.buyer), bUpd);
  return b;
};
const seedMarket = async () => {
  await compAt("uA", "nuclear");
  await labAt("uA", { elec: 10, price: 300, cash: 0 });
  await compAt("uB", "ai");
  await labAt("uB", { cash: 10000 });
};
await t("사고팔기: 원자력 회사가 전기를 팔고, 인공지능 회사 사장이 같은 묶음에서 사요", async () => {
  await seedMarket();
  const bob = pw("uB", "bob");
  await assertSucceeds(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 3, total: 900,
    sellerCash: 900, sellerElec: 7, buyerCash: 9100, buyerElec: 3 }).commit());
  const s = await readLab("uA"), bu = await readLab("uB");
  check("판 쪽: 금고 900 (센트), 창고 7", s.cash === 900 && s.elec === 7);
  check("산 쪽: 금고 9100, 창고 3, 기록 남음", bu.cash === 9100 && bu.elec === 3 && bu.bought.from === "uA");
});
await t("사고팔기 막힘: 한쪽만 쓰거나, 금액·재고·사는 사람이 틀리면 안 돼요", async () => {
  await seedMarket();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob"), carol = pw("uX", "carol");
  // 파는 쪽만 기록을 쓰면 안 돼요 (산 쪽 기록이 같은 묶음에 없어요)
  const sellOnly = writeBatch(alice);
  sellOnly.update(labRefOf(alice, "uA"), { cash: 900, elec: 7, sold: { to: "uB", kind: "e", n: 3, total: 900, at: serverTimestamp() } });
  await assertFails(sellOnly.commit());
  // 산 쪽만 쓰면 안 돼요 (파는 쪽 기록이 없어요)
  const buyOnly = writeBatch(bob);
  buyOnly.update(labRefOf(bob, "uB"), { cash: 9100, elec: 3, bought: { from: "uA", kind: "e", n: 3, total: 900, at: serverTimestamp() } });
  await assertFails(buyOnly.commit());
  await assertFails(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 3, total: 800, sellerCash: 800, sellerElec: 7, buyerCash: 9200, buyerElec: 3 }).commit()); // 단가 300 × 3 = 900
  await assertFails(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 3, total: 900, sellerCash: 900, sellerElec: 7, buyerCash: 9000, buyerElec: 3 }).commit()); // 산 쪽 돈이 맞지 않아요
  await assertFails(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 11, total: 3300, sellerCash: 3300, sellerElec: -1, buyerCash: 6700, buyerElec: 11 }).commit()); // 재고(10)보다 많이 못 팔아요
  await assertFails(buyBatch(carol, { seller: "uA", buyer: "uB", kind: "e", n: 3, total: 900, sellerCash: 900, sellerElec: 7, buyerCash: 9100, buyerElec: 3 }).commit()); // 남의 회사로 살 수 없어요
  const s = await readLab("uA");
  check("막힌 뒤에도 파는 쪽은 그대로 (창고 10, 금고 0)", s.elec === 10 && s.cash === 0 && s.sold === undefined);
});
await t("사고팔기: 지난 거래 기록을 다시 쓸 수 없어요 (거래 시각은 이번 쓰기의 시각)", async () => {
  await seedMarket();
  const bob = pw("uB", "bob");
  await assertSucceeds(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 1, total: 300, sellerCash: 300, sellerElec: 9, buyerCash: 9700, buyerElec: 1 }).commit());
  await assertFails(buyBatch(bob, { seller: "uA", buyer: "uB", kind: "e", n: 1, total: 300, at: EPOCH, sellerCash: 600, sellerElec: 8, buyerCash: 9400, buyerElec: 2 }).commit()); // 옛 시각으로 다시 쓰기
});
await t("사고팔기: 사는 회사는 인공지능 회사만(전기·컴퓨터), 파는 회사는 맞는 종류만", async () => {
  await seedMarket();
  await compAt("uF", "food");
  await labAt("uF", { cash: 10000 });
  await labAt("uC", { elec: 10, price: 300, cash: 0 }); // 컴퓨터 회사이지만 전기를 팔 수는 없어요
  await compAt("uC", "pc");
  const frank = pw("uF", "frank"), bob = pw("uB", "bob");
  await assertFails(buyBatch(frank, { seller: "uA", buyer: "uF", kind: "e", n: 1, total: 300, sellerCash: 300, sellerElec: 9, buyerCash: 9700, buyerElec: 1 }).commit()); // 식품 회사는 전기를 못 사요
  await assertFails(buyBatch(bob, { seller: "uC", buyer: "uB", kind: "e", n: 1, total: 300, sellerCash: 300, sellerElec: 9, buyerCash: 9700, buyerElec: 1 }).commit()); // 컴퓨터 회사는 전기를 못 팔아요
});
await t("사고팔기: 컴퓨터는 파는 회사가 출시한 모델만, 같은 모델이면 더해지고 다른 모델이면 바꿔요", async () => {
  await compAt("uB", "ai");
  await labAt("uB", { cash: 10000 });
  await compAt("uC", "pc");
  await labAt("uC", { rel: { cap: 6, spd: 3, pow: 2 }, cap: 6, spd: 3, pow: 2, price: 500, cash: 0 });
  await compAt("uG", "pc");
  await labAt("uG", { rel: { cap: 4, spd: 4, pow: 4 }, cap: 4, spd: 4, pow: 4, price: 400, cash: 0 });
  const bob = pw("uB", "bob");
  const m1 = { cap: 6, spd: 3, pow: 2 };
  await assertSucceeds(buyBatch(bob, { seller: "uC", buyer: "uB", kind: "p", n: 2, total: 1000, model: m1, sellerCash: 1000, buyerCash: 9000, buyerPcN: 2, buyerPcM: m1 }).commit());
  await assertSucceeds(buyBatch(bob, { seller: "uC", buyer: "uB", kind: "p", n: 1, total: 500, model: m1, sellerCash: 1500, buyerCash: 8500, buyerPcN: 3, buyerPcM: m1 }).commit());
  const bu = await readLab("uB");
  check("같은 모델은 더해져요 (3대)", bu.pcN === 3 && bu.pcM.cap === 6);
  await assertFails(buyBatch(bob, { seller: "uC", buyer: "uB", kind: "p", n: 1, total: 500, model: m1, sellerCash: 2000, buyerCash: 8000, buyerPcN: 5, buyerPcM: m1 }).commit()); // 대수가 틀려요
  const m2 = { cap: 4, spd: 4, pow: 4 };
  await assertFails(buyBatch(bob, { seller: "uG", buyer: "uB", kind: "p", n: 1, total: 400, model: m1, sellerCash: 400, buyerCash: 8100, buyerPcN: 1, buyerPcM: m2 }).commit()); // 기록 모델이 파는 모델과 달라요
  await assertSucceeds(buyBatch(bob, { seller: "uG", buyer: "uB", kind: "p", n: 1, total: 400, model: m2, sellerCash: 400, buyerCash: 8100, buyerPcN: 1, buyerPcM: m2 }).commit()); // 다른 모델은 바꿔요 (1대)
  const bu2 = await readLab("uB");
  check("다른 모델이면 바뀌고 1대", bu2.pcN === 1 && bu2.pcM.cap === 4);
});
await t("사고팔기: 인공지능 사용 시간은 누구나 살 수 있고, 출시한 인공지능만 팔려요", async () => {
  await compAt("uD", "ai");
  await labAt("uD", { aiData: 50, aiScore: 5, price: 200, cash: 0 });
  await compAt("uE", "food");
  await labAt("uE", { cash: 1000 });
  await compAt("uZ", "ai");
  await labAt("uZ", { aiData: 50, aiScore: -1, price: 200, cash: 0 });
  const carol = pw("uE", "carol");
  await assertFails(buyBatch(carol, { seller: "uZ", buyer: "uE", kind: "h", n: 2, total: 400, sellerCash: 400, buyerCash: 600, buyerAiH: 2 }).commit()); // 출시 안 한 인공지능은 못 팔아요
  await assertSucceeds(buyBatch(carol, { seller: "uD", buyer: "uE", kind: "h", n: 2, total: 400, sellerCash: 400, buyerCash: 600, buyerAiH: 2 }).commit());
  const eu = await readLab("uE");
  check("사용 시간 2 (금고 600)", eu.aiH === 2 && eu.cash === 600);
});
await t("사고팔기: 회사 사람이 판매·구매 기록이나 물건 숫자를 혼자 바꿀 수 없어요", async () => {
  await seedMarket();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await assertFails(updateDoc(labRefOf(alice, "uA"), { sold: { to: "uB", kind: "e", n: 1, total: 300, at: serverTimestamp() } }));
  await assertFails(updateDoc(labRefOf(bob, "uB"), { pcN: 5 }));
  await assertFails(updateDoc(labRefOf(bob, "uB"), { bought: { from: "uA", kind: "e", n: 1, total: 300, at: serverTimestamp() } }));
  await assertFails(updateDoc(labRefOf(bob, "uB"), { aiH: 9 }));
});

console.log("\n[학습]");
await t("학습: 사장이 컴퓨터로 학습을 시작하고, 전기가 나가고, 데이터는 그대로예요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await labSeed({ aiData: 100, pcN: 2, pcM: { cap: 5, spd: 4, pow: 3 }, elec: 50 });
  // 40 MB: 배치 8(40÷5), 전기 24(8×3), 시간 2초(8÷4), 점수 3(40×9÷100)
  const trn = (d, secs, score) => ({ d, secs, score, started: serverTimestamp() });
  await assertFails(updateDoc(labRef(bob), { trn: trn(40, 2, 3), elec: 26 })); // 직원은 학습을 못 시켜요
  await assertFails(updateDoc(labRef(pw("uC", "carol")), { trn: trn(40, 2, 3), elec: 26 })); // 회사 밖 사람도 못 시켜요
  await assertFails(updateDoc(labRef(alice), { trn: trn(40, 2, 3), elec: 40 })); // 전기가 나가야 해요
  await assertFails(updateDoc(labRef(alice), { trn: trn(40, 3, 3), elec: 26 })); // 시간이 맞아야 해요
  await assertFails(updateDoc(labRef(alice), { trn: trn(40, 2, 4), elec: 26 })); // 점수가 맞아야 해요
  await assertFails(updateDoc(labRef(alice), { trn: trn(101, 3, 4), elec: 26 })); // 데이터보다 많이 못 써요
  await assertFails(updateDoc(labRef(alice), { trn: { d: 40, secs: 2, score: 3, started: EPOCH }, elec: 26 })); // 과거 시각 불가
  await assertSucceeds(updateDoc(labRef(alice), { trn: trn(40, 2, 3), elec: 26 })); // 학습 시작
  await assertFails(updateDoc(labRef(alice), { trn: trn(10, 1, 0), elec: 23 })); // 학습 중에는 또 못 시작해요
});
await t("학습: 결과는 시간이 지난 뒤에만 회사 사람 누구나 받고, 출시는 사장만 해요", async () => {
  await coSeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob"), carol = pw("uC", "carol");
  await seed(jobSeed);
  await labSeed({ aiData: 100, pcN: 1, pcM: { cap: 10, spd: 1, pow: 3 }, elec: 50 });
  // 20 MB: 배치 2(20÷10), 전기 6(2×3), 시간 2초(2÷1), 점수 2(20×11÷100)
  await assertSucceeds(updateDoc(labRef(alice), { trn: { d: 20, secs: 2, score: 2, started: serverTimestamp() }, elec: 44 }));
  await assertFails(updateDoc(labRef(bob), { trn: null, aiDev: 2 })); // 시간이 덜 지났어요
  await sleep(2500);
  await assertFails(updateDoc(labRef(carol), { trn: null, aiDev: 2 })); // 회사 밖 사람은 못 받아요
  await assertFails(updateDoc(labRef(bob), { trn: null, aiDev: 3 })); // 점수는 정해진 값(2)만
  await assertSucceeds(updateDoc(labRef(bob), { trn: null, aiDev: 2 })); // 직원이 결과를 받아요
  await assertFails(updateDoc(labRef(bob), { aiScore: 2 })); // 직원은 출시 못 해요
  await assertFails(updateDoc(labRef(alice), { aiScore: 3 })); // 출시는 개발 점수와 같아야 해요
  await assertSucceeds(updateDoc(labRef(alice), { aiScore: 2 })); // 사장이 출시
});

console.log("\n[음식]");
const prodSeed = (cid, pid, over = {}) => seed((d) => setDoc(doc(d, "companies/" + cid + "/products/" + pid), { owner: cid, cat: "food", priceCents: 300, costCents: 100, active: true, paused: false, at: EPOCH, ...over }));
const prodRef = (db, pid = "p1", cid = "uA") => doc(db, "companies/" + cid + "/products/" + pid);
const readProd = async (pid = "p1", cid = "uA") => { let data; await env.withSecurityRulesDisabled(async (c) => { data = (await getDoc(doc(c.firestore(), "companies/" + cid + "/products/" + pid))).data(); }); return data; };
// 공장 돌리기: 재료값을 금고에서 내고, 재고를 같은 묶음에서 바로 늘려요
const runB = (db, n, cash, stockDelta = n, pid = "p1") => { const b = writeBatch(db); b.update(labRef(db), { cash, prod: { pid, n, started: serverTimestamp() } }); b.update(prodRef(db, pid), { stock: increment(stockDelta) }); return b.commit(); };
await t("음식: 판매를 끝낸 상품은 돌릴 수 없고, 멈춘 상품은 돌릴 수 있어요", async () => {
  await coSeed();
  await labSeed({ cash: 10000 });
  await prodSeed("uA", "p1", { active: false });
  await assertFails(updateDoc(labRef(pw("uA", "alice")), { prod: { pid: "p1", left: 1, at: serverTimestamp() } }));
  await prodSeed("uA", "p1", { paused: true });
  await assertSucceeds(updateDoc(labRef(pw("uA", "alice")), { prod: { pid: "p1", left: 1, at: serverTimestamp() } }));
});

console.log("\n[상점]");
const shopOp = (n, tokens, cid = "uA", pid = "p1") => ({ kind: "shop", cid, pid, n, tokens });
// 사기 묶음: 지갑(paid만큼 빠지고 사기 기록), 파는 회사 금고(cents만큼 늘어요), 상품 재고(stock만큼 줄어요)가 같은 묶음에서 바뀌어요
const buyBatch2 = (db, uid, n, tokens, o = {}) => {
  const b = writeBatch(db);
  if (o.wallet !== false) b.update(doc(db, "wallets/" + uid), { bal: increment(-(o.paid ?? tokens)), wt: serverTimestamp(), op: o.op ?? shopOp(n, tokens) });
  if (o.lab !== false) b.update(labRef(db, "uA"), { cash: increment(o.cents ?? tokens * 100) });
  if (o.prod !== false) b.update(prodRef(db), { stock: increment(-(o.stock ?? n)) });
  return b.commit();
};
await t("상점: 지갑·금고·재고가 같은 묶음에서 맞게 바뀌면 사고, 하나라도 빠지면 못 사요", async () => {
  await coSeed();
  await labSeed({ cash: 0 });
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300 });
  const bob = pw("uB", "bob");
  await assertFails(buyBatch2(bob, "uB", 3, 9, { wallet: false })); // 지갑 없이 금고·재고만은 안 돼요
  await assertFails(buyBatch2(bob, "uB", 3, 9, { lab: false })); // 금고가 안 늘면 안 돼요
  await assertFails(buyBatch2(bob, "uB", 3, 9, { prod: false })); // 재고가 안 줄면 안 돼요
  await assertFails(buyBatch2(bob, "uB", 3, 8, { paid: 8, cents: 800 })); // 값(900 센트)보다 싸게는 안 돼요
  await assertFails(buyBatch2(bob, "uB", 3, 10, { paid: 10, cents: 1000 })); // 값보다 많이도 안 돼요
  await assertFails(buyBatch2(bob, "uB", 6, 18, { stock: 6, cents: 1800 })); // 재고(5)보다 많이는 못 사요
  await assertFails(buyBatch2(bob, "uB", 3, 9, { paid: 8 })); // 지갑에서 빠진 양과 기록이 달라요
  await assertSucceeds(buyBatch2(bob, "uB", 3, 9));
  check("금고 900 센트", (await readLab("uA")).cash === 900);
  check("재고 2", (await readProd()).stock === 2);
});
await t("상점: 지난번 사기 기록을 다시 써서 공짜로 살 수 없고, 0 토큰으로도 못 사요", async () => {
  await coSeed();
  await labSeed({ cash: 0 });
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300 });
  const bob = pw("uB", "bob");
  await assertSucceeds(buyBatch2(bob, "uB", 1, 3)); // 한 번 산다
  // 방금 산 기록은 그대로 두고 금고·재고만 다시 바꾸려는 속임수
  const b = writeBatch(bob);
  b.update(labRef(bob, "uA"), { cash: increment(300) });
  b.update(prodRef(bob), { stock: increment(-1) });
  await assertFails(b.commit());
  await sleep(2100);
  await assertFails(buyBatch2(bob, "uB", 1, 0)); // 0 토큰으로 사기는 안 돼요
  check("금고는 300 센트 그대로", (await readLab("uA")).cash === 300);
});
await t("상점: 소수 가격(0.8 토큰)은 올려서 받아요", async () => {
  await coSeed();
  await labSeed({ cash: 0 });
  await prodSeed("uA", "p1", { stock: 5, priceCents: 80 });
  await seed((d) => setDoc(doc(d, "wallets/uC"), { bal: 100, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } }));
  const carol = pw("uC", "carol");
  await assertFails(buyBatch2(carol, "uC", 2, 1)); // 1.6 토큰을 1 토큰에 사면 안 돼요
  await assertFails(buyBatch2(carol, "uC", 2, 3)); // 3 토큰은 너무 많아요
  await assertSucceeds(buyBatch2(carol, "uC", 2, 2)); // 2 토큰
  check("금고 200 센트", (await readLab("uA")).cash === 200);
  check("재고 3", (await readProd()).stock === 3);
});
await t("상점: 회사 밖 사람도 살 수 있어요, 멈춘·끝난 상품과 로그인하지 않은 사람은 못 사요", async () => {
  await coSeed();
  await labSeed({ cash: 0 });
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300, paused: true });
  await seed((d) => setDoc(doc(d, "wallets/uC"), { bal: 100, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } }));
  const carol = pw("uC", "carol");
  await assertFails(buyBatch2(carol, "uC", 1, 3)); // 멈춘 상품
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300, active: false });
  await assertFails(buyBatch2(carol, "uC", 1, 3)); // 끝난 상품
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300 });
  await assertFails(buyBatch2(anon(), "uC", 1, 3)); // 로그인하지 않으면 안 돼요
  await assertSucceeds(buyBatch2(carol, "uC", 1, 3)); // 회사 밖 사람도 살 수 있어요
  check("재고 4", (await readProd()).stock === 4);
});
await t("상점: 재고가 있는 음식 상품을 여러 회사에서 한꺼번에 찾아요 (로그인한 사람만)", async () => {
  await coSeed();
  await seed((d) => setDoc(doc(d, "companies/uC"), { name: "다른 회사", logo: "", kind: "food", owner: "uC", products: [], open: 0, staff: 0, at: EPOCH }));
  await prodSeed("uA", "p1", { stock: 5 });
  await prodSeed("uA", "p2", { stock: 0 });
  await prodSeed("uC", "p3", { stock: 2 });
  const q = query(collectionGroup(pw("uC", "carol"), "products"), where("stock", ">", 0), limit(50));
  await assertSucceeds(getDocs(q));
  const snap = await getDocs(q);
  check("재고 있는 상품 2개", snap.docs.length === 2);
  check("회사 번호를 알 수 있어요 (uA, uC)", snap.docs.map((d) => d.ref.parent.parent.id).sort().join() === "uA,uC");
  await assertFails(getDocs(query(collectionGroup(anon(), "products"), limit(5))));
});

console.log("\n[먹기]");
// 인벤토리: 내가 가진 음식 칸. 먹으면 한 개가 줄고, 같은 묶음에서 먹은 사람의 상태가 올라가요
const dec1h = (v, full) => v - (3600e3 * 100) / full; // 한 시간 전에 기록한 값이 지금 닳은 만큼
const readVit = async (uid) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(doc(c.firestore(), "vitals/" + uid))).data(); }); return d; };
const vitSeed = (uid, over = {}) => seed((d) => setDoc(doc(d, "vitals/" + uid), { h: 60, t: 30, e: 60, at: Date.now() - 3600e3, deaths: 0, ...over }));
const invFields = (cid, pid, group, n) => ({ cid, pid, group, name: "생수", item: "water", shape: 1, color: -1, cap: 3, capColor: 5, n });
const itemSeed = (uid, cid, pid, group, n) => seed((d) => setDoc(doc(d, `inventory/${uid}/items/${cid}_${pid}`), invFields(cid, pid, group, n)));
const invRef = (db, uid, cid = "uA", pid = "p1") => doc(db, `inventory/${uid}/items/${cid}_${pid}`);
const readItem = async (uid, cid = "uA", pid = "p1") => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(doc(c.firestore(), `inventory/${uid}/items/${cid}_${pid}`))).data(); }); return d; };
// 먹기 묶음: 칸(n)을 한 개 줄이고 상태를 써요. invUid는 칸의 주인이에요 (남의 칸을 건드리는 시험에 써요)
const eatBatch = (db, uid, o, invUid = uid) => {
  const b = writeBatch(db);
  b.update(invRef(db, invUid, o.cid, o.pid), { n: increment(-1) });
  b.update(doc(db, "vitals/" + uid), { h: o.h, t: o.t, e: o.e, at: o.at ?? Date.now(), eat: { cid: o.cid, pid: o.pid } });
  return b.commit();
};
await t("먹기: 내 인벤토리에서 물을 먹으면 목마름이 20 올라가고 한 개가 줄어요 (나머지는 그대로)", async () => {
  await itemSeed("uA", "uA", "p1", "water", 3);
  await vitSeed("uA");
  const alice = pw("uA", "alice");
  const t2 = dec1h(30, 64800000) + 20;
  await assertFails(updateDoc(doc(alice, "vitals/uA"), { h: dec1h(60, 86400000), t: t2, e: dec1h(60, 2592000000), at: Date.now(), eat: { cid: "uA", pid: "p1" } })); // 칸을 한 개 줄이지 않으면 안 돼요
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: dec1h(60, 86400000), t: dec1h(30, 64800000), e: dec1h(60, 2592000000) })); // 목마름이 안 오르면 안 돼요
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: dec1h(60, 86400000) - 10, t: t2, e: dec1h(60, 2592000000) })); // 다른 상태를 마음대로 바꾸면 안 돼요
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: dec1h(60, 86400000), t: t2, e: dec1h(60, 2592000000) }));
  check("칸 2개 남음", (await readItem("uA")).n === 2);
  const v = await readVit("uA");
  check("목마름 약 50", Math.abs(v.t - t2) < 0.05);
  check("배고픔은 닳은 값 그대로", Math.abs(v.h - dec1h(60, 86400000)) < 0.05);
});
await t("먹기: 회사 식품 성능이 200이면 올라가는 양이 40이에요", async () => {
  await seed((d) => setDoc(doc(d, "companies/uA/lab/main"), labFields({ fperf: 200 })));
  await itemSeed("uA", "uA", "p1", "water", 3);
  await vitSeed("uA", { t: 30 });
  const alice = pw("uA", "alice");
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: dec1h(60, 86400000), t: dec1h(30, 64800000) + 20, e: dec1h(60, 2592000000) })); // 20만 오르면 안 돼요
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: dec1h(60, 86400000), t: dec1h(30, 64800000) + 40, e: dec1h(60, 2592000000) }));
});
await t("먹기: 남의 인벤토리는 건드릴 수 없고, 쉬는 중에도 못 먹어요", async () => {
  await itemSeed("uA", "uA", "p1", "water", 3);
  await vitSeed("uB");
  await vitSeed("uA");
  const args = { cid: "uA", pid: "p1", h: dec1h(60, 86400000), t: dec1h(30, 64800000) + 40, e: dec1h(60, 2592000000) };
  await assertFails(eatBatch(pw("uB", "bob"), "uB", args, "uA")); // 밥이 앨리스의 칸을 줄일 수 없어요
  await vitSeed("uA", { at: Date.now() + 3600e3 }); // 쉬는 중 (다시 일어날 시각이 아직 안 됐어요)
  await assertFails(eatBatch(pw("uA", "alice"), "uA", { ...args, at: Date.now() }));
  check("칸 그대로 3개", (await readItem("uA")).n === 3);
});
await t("먹기: 기본 20을 올리고(성능 100), 100을 넘지 않아요", async () => {
  await seed((d) => setDoc(doc(d, "vitals/uA"), { h: 95, t: 50, e: 50, at: Date.now(), deaths: 0 }));
  await itemSeed("uA", "uA", "p2", "snack", 2);
  await itemSeed("uA", "uA", "p3", "meal", 2);
  await itemSeed("uA", "uA", "p4", "energy", 2);
  await itemSeed("uA", "uA", "p5", "snack", 2);
  const alice = pw("uA", "alice");
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p2", h: 115, t: 50, e: 50 })); // 100을 넘을 수 없어요
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p5", h: 95, t: 50, e: 50 })); // 음식을 먹었는데 배고픔이 안 오르면 안 돼요
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p2", h: 100, t: 50, e: 50 })); // 95 + 20 → 100에서 멈춰요
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p4", h: 100, t: 50, e: 70 })); // 에너지 50 + 20
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p3", h: 100, t: 50, e: 70 })); // 식사: 배고픔은 이미 100
  check("p2 1개 남음", (await readItem("uA", "uA", "p2")).n === 1);
  check("p3 1개 남음", (await readItem("uA", "uA", "p3")).n === 1);
  check("p4 1개 남음", (await readItem("uA", "uA", "p4")).n === 1);
  check("p5는 그대로 2개", (await readItem("uA", "uA", "p5")).n === 2);
});

console.log("\n[인벤토리]");
// 꺼내기 (사장): 창고에서 한 개가 줄면 내 인벤토리에 한 개가 들어와요 (같은 묶음)
const takeBatch = (db, uid, pid, addN = 1) => {
  const b = writeBatch(db);
  b.update(prodRef(db, pid), { stock: increment(-1) });
  b.set(doc(db, `inventory/${uid}/items/uA_${pid}`), invFields("uA", pid, "water", addN));
  return b.commit();
};
await t("인벤토리: 사장이 창고에서 한 개 꺼내면 내 인벤토리에 한 개가 들어와요 (직원은 못 꺼내요)", async () => {
  await coSeed();
  await seed(jobSeed);
  await prodSeed("uA", "p1", { stock: 3, group: "water" });
  const alice = pw("uA", "alice");
  await assertFails(setDoc(doc(alice, "inventory/uA/items/uA_p1"), invFields("uA", "p1", "water", 1))); // 창고가 줄지 않으면 안 돼요
  await assertFails(takeBatch(alice, "uA", "p1", 2)); // 한 개씩만 꺼낼 수 있어요
  await assertFails(takeBatch(pw("uB", "bob"), "uB", "p1", 1)); // 직원은 꺼낼 수 없어요
  await assertSucceeds(takeBatch(alice, "uA", "p1", 1));
  check("창고 2개", (await readProd()).stock === 2);
  check("인벤토리 1개", (await readItem("uA")).n === 1);
});
await t("인벤토리: 상점에서 사면 산 만큼 내 인벤토리에 들어와요 (사기 기록과 같은 묶음)", async () => {
  await coSeed();
  await labSeed({ cash: 0 });
  await prodSeed("uA", "p1", { stock: 5, priceCents: 300, group: "water" });
  const bob = pw("uB", "bob");
  const buyWithItem = (n, tokens, inv = n) => {
    const b = writeBatch(bob);
    b.update(doc(bob, "wallets/uB"), { bal: increment(-tokens), wt: serverTimestamp(), op: shopOp(n, tokens) });
    b.update(labRef(bob, "uA"), { cash: increment(tokens * 100) });
    b.update(prodRef(bob), { stock: increment(-n) });
    b.set(doc(bob, "inventory/uB/items/uA_p1"), invFields("uA", "p1", "water", inv));
    return b.commit();
  };
  await assertFails(buyWithItem(2, 6, 3)); // 산 만큼만 들어와요
  await assertSucceeds(buyWithItem(2, 6));
  check("인벤토리 2개", (await readItem("uB")).n === 2);
});
await t("인벤토리: 마음대로 늘릴 수 없고, 남의 칸은 못 건드려요", async () => {
  await itemSeed("uA", "uA", "p1", "water", 1);
  const alice = pw("uA", "alice");
  await assertFails(updateDoc(invRef(alice, "uA"), { n: 5 })); // 늘리기 (사기나 꺼내기 없이)
  await assertFails(updateDoc(invRef(pw("uB", "bob"), "uA"), { n: 0 })); // 남의 칸
  await assertSucceeds(updateDoc(invRef(alice, "uA"), { n: 0 })); // 한 개 줄이기 (버리기)
  check("인벤토리 0개", (await readItem("uA")).n === 0);
});

console.log("\n[관리]");
// 관리자 (오너 계정): 인증토큰을 만들고, 3개가 같을 때만 행동이 돼요. 한 번 쓰면 없어지고, 5분이 지나면 못 써요
const ownerDb = () => pw("uOwner", "owner");
const TK = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];
const issueTk = (db, tk = TK, expMs = 300000) => setDoc(doc(db, "adminAuth/uOwner"), { tk, exp: Date.now() + expMs });
const readWallet = async (uid) => { let d; await env.withSecurityRulesDisabled(async (c) => { d = (await getDoc(doc(c.firestore(), "wallets/" + uid))).data(); }); return d.bal; };
const grantB = (db, tk, n = 50, { consume = true } = {}) => {
  const b = writeBatch(db);
  b.update(doc(db, "wallets/uA"), { bal: increment(n), wt: serverTimestamp(), op: { kind: "grant", amt: n, tk } });
  if (consume) b.delete(doc(db, "adminAuth/uOwner"));
  return b.commit();
};
await t("관리: 오너만 인증토큰을 만들 수 있고, 3개와 5분 규칙을 지켜야 해요", async () => {
  await seed(seedBase);
  await assertFails(issueTk(pw("uB", "bob"))); // 오너가 아니면 못 만들어요
  await assertFails(issueTk(ownerDb(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb"])); // 3개여야 해요
  await assertFails(issueTk(ownerDb(), TK, 3600e3)); // 5분을 넘는 기한은 안 돼요
  await assertSucceeds(issueTk(ownerDb()));
});
await t("관리: 토큰 3개가 다 맞아야 지급되고, 한 번 쓰면 없어져요", async () => {
  await seed(seedBase);
  await issueTk(ownerDb());
  await assertFails(grantB(ownerDb(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "dddddddddddd"], 50)); // 하나라도 다르면 안 돼요
  await assertFails(grantB(ownerDb(), TK, 50, { consume: false })); // 토큰을 없애지 않으면 안 돼요
  await assertSucceeds(grantB(ownerDb(), TK, 50));
  const w = await readWallet("uA");
  check("지급 후 잔액 +50", w === 1250050);
  await assertFails(grantB(ownerDb(), TK, 50)); // 같은 토큰은 두 번 못 써요
});
await t("관리: 인증토큰은 5분이 지나면 쓸 수 없어요", async () => {
  await seed(seedBase);
  await issueTk(ownerDb(), TK, 2000);
  await sleep(2600);
  await assertFails(grantB(ownerDb(), TK, 50));
});
await t("관리: 공지는 오너만 쓰고, 토큰이 맞아야 써져요", async () => {
  await seed(seedBase);
  await issueTk(ownerDb());
  const notice = (db, tk, extra = {}) => { const b = writeBatch(db); b.set(doc(db, "notices/n1"), { title: "점검", body: "점검 안내", by: "uOwner", createdAt: serverTimestamp(), tk, ...extra }); b.delete(doc(db, "adminAuth/uOwner")); return b.commit(); };
  await assertFails(notice(pw("uA", "alice"), TK)); // 오너가 아니에요
  await assertFails(notice(ownerDb(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "zzzzzzzzzzzz"])); // 토큰이 달라요
  await assertFails(notice(ownerDb(), TK, { options: ["하나"] })); // 투표 항목은 2개 이상
  await assertSucceeds(notice(ownerDb(), TK, { options: ["예", "아니오"] }));
  await assertSucceeds(getDoc(doc(pw("uA", "alice"), "notices/n1")));
});
await t("공지: 투표는 한 번만, 고르는 번호는 항목 안에서만, 목록은 오너만 봐요", async () => {
  await seed(seedBase);
  await issueTk(ownerDb());
  const od = ownerDb();
  const b = writeBatch(od); b.set(doc(od, "notices/n2"), { title: "투표", body: "고르세요", by: "uOwner", createdAt: serverTimestamp(), tk: TK, options: ["가", "나"] }); b.set(doc(od, "meta/noticeIndex"), { ids: ["n2"] }); b.delete(doc(od, "adminAuth/uOwner")); await assertSucceeds(b.commit());
  await assertSucceeds(getDoc(doc(pw("uA", "alice"), "meta/noticeIndex")));
  await assertSucceeds(setDoc(doc(pw("uA", "alice"), "notices/n2/votes/uA"), { choice: 1, at: serverTimestamp() }));
  await assertFails(setDoc(doc(pw("uA", "alice"), "notices/n2/votes/uA"), { choice: 2, at: serverTimestamp() })); // 항목은 2개뿐
  await assertFails(setDoc(doc(pw("uB", "bob"), "notices/n2/votes/uA"), { choice: 0, at: serverTimestamp() })); // 남의 이름으로는 못 골라요
  await assertFails(getDoc(doc(pw("uA", "alice"), "notices/n2/votes/uB"))); // 남의 선택은 못 봐요
  await assertFails(getDocs(collection(pw("uA", "alice"), "notices")));  // 목록은 오너만
  await assertSucceeds(getDocs(collection(ownerDb(), "notices")));
  await assertSucceeds(setDoc(doc(pw("uA", "alice"), "noticeReads/uA"), { seen: { n2: true } }));
  await assertFails(setDoc(doc(pw("uB", "bob"), "noticeReads/uA"), { seen: { n2: true } })); // 남의 읽음 기록은 못 써요
  const da = pw("uA", "alice");
  await assertFails(writeBatch(da).set(doc(da, "meta/noticeIndex"), { ids: ["x"] }).commit()); // 목록은 오너만
});
await t("관리: 계정 데이터 삭제는 오너가 토큰을 써서만 돼요 (기록이 남아요)", async () => {
  await seed(seedBase);
  await issueTk(ownerDb());
  const del = (db) => { const b = writeBatch(db); b.set(doc(db, "adminLog/l1"), { tk: TK, kind: "delete", target: "uA", at: serverTimestamp() }); b.delete(doc(db, "profiles/uA")); b.delete(doc(db, "wallets/uA")); b.delete(doc(db, "adminAuth/uOwner")); return b.commit(); };
  await assertFails(del(pw("uB", "bob")));
  await assertSucceeds(del(ownerDb()));
  let gone; await env.withSecurityRulesDisabled(async (c) => { gone = !(await getDoc(doc(c.firestore(), "profiles/uA"))).exists(); });
  check("프로필이 지워졌어요", gone);
});
await t("설정: 이름은 가입할 때 정한 이름으로만 저장돼요 (바꿀 수 없어요)", async () => {
  await seed(seedBase);
  const alice = pw("uA", "alice");
  await assertFails(setDoc(doc(alice, "users/uA"), { profile: { name: "다른 이름", bio: "" }, updatedAt: Date.now() }));
  await assertSucceeds(setDoc(doc(alice, "users/uA"), { profile: { name: "김철수", bio: "소개" }, updatedAt: Date.now() }));
});

console.log("\n[상태]");
await t("상태: 처음엔 100%로만 만들고, 안 쓰러졌으면 기록을 못 바꿔요", async () => {
  await seed(seedBase);
  const a = pw("uA", "alice");
  await assertFails(setDoc(doc(a, "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now(), deaths: 0 }.h === 100 ? { h: 100, t: 100, e: 50, at: Date.now(), deaths: 0 } : {}));
  await assertFails(setDoc(doc(a, "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now() - 3600e3, deaths: 0 })); // 과거로 시간 조작
  await assertFails(setDoc(doc(pw("uB", "bob"), "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now(), deaths: 0 }));
  await assertSucceeds(setDoc(doc(a, "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now(), deaths: 0 }));
  await assertFails(getDoc(doc(pw("uB", "bob"), "vitals/uA")));
  // 방금 만들었으니 닳지 않았어요: 쓰러졌다고 쓸 수 없어요 / 값을 올릴 수도 없어요
  await assertFails(updateDoc(doc(a, "vitals/uA"), { h: 10, t: 10, e: 10, at: Date.now() + 3600e3, deaths: 1 }));
  await assertFails(updateDoc(doc(a, "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now() }));
});
await t("상태: 정말 0%가 됐을 때만 쓰러짐을 기록하고, 10%·쉬는 시간이 맞아야 해요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "vitals/uA"), { h: 100, t: 100, e: 100, at: Date.now() - 30 * 3600e3, deaths: 0 }); });
  const a = pw("uA", "alice");
  const ref = doc(a, "vitals/uA");
  await assertFails(updateDoc(ref, { h: 50, t: 50, e: 50, at: Date.now() + 3600e3, deaths: 1 })); // 10%가 아님
  await assertFails(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now(), deaths: 1 })); // 쉬는 시간 없음
  await assertFails(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now() + 3600e3, deaths: 2 })); // 횟수 건너뜀
  await assertSucceeds(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now() + 3600e3, deaths: 1 }));
  await assertFails(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now() + 7200e3, deaths: 2 })); // 쉬는 중에는 또 못 써요
});
await t("상태: 두 번째로 쓰러지면 2시간 쉬어요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "vitals/uA"), { h: 10, t: 10, e: 10, at: Date.now() - 30 * 3600e3, deaths: 1 }); });
  const ref = doc(pw("uA", "alice"), "vitals/uA");
  await assertFails(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now() + 3600e3, deaths: 2 })); // 1시간만 쉬려는 속임수
  await assertSucceeds(updateDoc(ref, { h: 10, t: 10, e: 10, at: Date.now() + 7200e3, deaths: 2 }));
});

// 공장: 돌리기(사장만, 서버 시각), 정산(만든 만큼만, 서버 시각 기준 최대치 이하), 공장 추가(500토큰, 돌고 있지 않을 때만)
const factorySeed = (labOver = {}) => seed(async (d) => {
  await setDoc(doc(d, "companies/uA/products/p1"), { owner: "uA", cat: "food", group: "water", item: "water", name: "생수", shape: 1, color: -1, costCents: 100, priceCents: 300, paused: false, active: true, stock: 0, at: EPOCH });
  await setDoc(doc(d, "companies/uA/lab/main"), labFields({ cash: 10000, ...labOver }));
});
await t("공장: 돌리기는 사장만, 시작 시각은 서버 시각, 돌고 있으면 또 못 돌려요", async () => {
  await coSeed();
  await factorySeed();
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await assertFails(updateDoc(labRef(bob), { prod: { pid: "p1", left: 3, at: serverTimestamp() } })); // 직원은 못 돌려요
  await assertFails(updateDoc(labRef(alice), { prod: { pid: "p1", left: 3, at: EPOCH } })); // 시작 시각은 서버 시각이어야 해요
  await assertFails(updateDoc(labRef(alice), { prod: { pid: "p1", left: 0, at: serverTimestamp() } })); // 개수는 1개 이상
  await assertSucceeds(updateDoc(labRef(alice), { prod: { pid: "p1", left: 3, at: serverTimestamp() } }));
  await assertFails(updateDoc(labRef(alice), { prod: { pid: "p1", left: 5, at: serverTimestamp() } })); // 돌고 있으면 또 못 돌려요
  await assertFails(updateDoc(doc(alice, "companies/uA/products/p1"), { stock: 5 })); // 재고만 따로 늘릴 수 없어요
});
await t("공장: 정산은 아직 시간이 안 지났으면 안 돼요 (재료값과 재고가 같이 바뀌어야 해요)", async () => {
  await coSeed();
  await factorySeed({ prod: { pid: "p1", left: 3, at: EPOCH } });
  const alice = pw("uA", "alice");
  // 시작한 지 60초가 지나지 않았으니 한 개도 받을 수 없어요
  await assertFails(updateDoc(labRef(alice), { cash: 9900, prod: { pid: "p1", left: 2, at: Timestamp.fromMillis(EPOCH.toMillis() + 60000) } }));
  await assertFails(updateDoc(labRef(alice), { cash: 9700, prod: null })); // 다 받은 척
  await assertFails(updateDoc(doc(alice, "companies/uA/products/p1"), { stock: 1 })); // 재고만 늘리기
  // 금고만 바꾸는 것도 안 돼요 (재고가 같은 묶음에서 늘어야 해요)
  await assertFails(updateDoc(labRef(alice), { cash: 9900 }));
});
await t("공장: 두 대면 30초마다 한 개씩 고르게 나와요 (정산은 만든 개수 × 60초 ÷ 대수만큼만 시각이 가요)", async () => {
  await coSeed();
  await factorySeed({ plv: 2, prod: { pid: "p1", left: 3, at: EPOCH, total: 3 } });
  const alice = pw("uA", "alice");
  const settle = (u, atShift, cash = 10000 - 100 * u) => {
    const b = writeBatch(alice);
    b.update(labRef(alice), { cash, prod: u === 3 ? deleteField() : { pid: "p1", left: 3 - u, at: Timestamp.fromMillis(EPOCH.toMillis() + atShift), total: 3 } });
    b.update(doc(alice, "companies/uA/products/p1"), { stock: u });
    return b;
  };
  await assertFails(settle(1, 60000).commit()); // 옛 방식(60초): 한 개에 30초만 가야 해요
  await assertFails(settle(1, 29000).commit()); // 시각이 덜 가면 같은 시간을 또 쓸 수 있어요
  await assertFails(settle(1, 30000, 10000).commit()); // 재료값이 안 나갔어요
  await assertSucceeds(settle(1, 30000).commit()); // 한 개: 30초
  await seed((d) => updateDoc(doc(d, "companies/uA/products/p1"), { stock: 0 }));
  await seed((d) => updateDoc(doc(d, "companies/uA/lab/main"), { cash: 10000, prod: { pid: "p1", left: 3, at: EPOCH, total: 3 } }));
  await assertSucceeds(settle(3, 0).commit().catch(() => { throw new Error("다 만든 정산은 시각이 필요 없어요"); })); // 세 개를 한 번에: 90초가 지났으면 되고, 다 만들면 기록이 지워져요
});
await t("공장: 돌리기는 총 개수(total)를 남기고, 다른 값이면 안 돼요", async () => {
  await coSeed();
  await factorySeed();
  const alice = pw("uA", "alice");
  await assertFails(updateDoc(labRef(alice), { prod: { pid: "p1", left: 3, at: serverTimestamp(), total: 9 } }));
  await assertSucceeds(updateDoc(labRef(alice), { prod: { pid: "p1", left: 3, at: serverTimestamp(), total: 3 } }));
});
await t("공장 추가: 500토큰을 금고에서 내고, 돌고 있으면 못 해요", async () => {
  await coSeed();
  await factorySeed({ cash: 60000 });
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await seed(jobSeed);
  await assertFails(updateDoc(labRef(bob), { plv: 2, cash: 10000 })); // 직원은 못 사요
  await assertFails(updateDoc(labRef(alice), { plv: 2, cash: 60000 })); // 돈을 안 뺐어요
  await assertFails(updateDoc(labRef(alice), { plv: 4, cash: 10000 })); // 한 번에 두 대는 못 사요
  await assertSucceeds(updateDoc(labRef(alice), { plv: 2, cash: 10000 }));
});
await t("공장 추가: 돌고 있을 때는 살 수 없어요", async () => {
  await coSeed();
  await factorySeed({ cash: 60000, prod: { pid: "p1", left: 2, at: EPOCH } });
  await assertFails(updateDoc(labRef(pw("uA", "alice")), { plv: 2, cash: 10000 }));
});

// 일하기: 에너지가 일한 만큼 내려가고, 회사 식품 성능은 같은 묶음에서만 올라가요. 에너지가 0이 되면 배고픔·목마름이 두 배로 닳아요
await t("일하기: 에너지가 일한 만큼 내려가고, 성능은 같은 묶음에서만 올라가요", async () => {
  await coSeed();
  await labSeed({});
  await seed(jobSeed);
  await seed((d) => setDoc(doc(d, "vitals/uB"), { h: 60, t: 30, e: 60, at: Date.now() - 3600e3, deaths: 0 }));
  const bob = pw("uB", "bob");
  const hNow = 60 - (3600e3 * 100) / 86400e3, tNow = 30 - (3600e3 * 100) / 64800e3, eNow = 60 - (3600e3 * 100) / 2592e6;
  const vitWork = (db, k, eDrop) => {
    const b = writeBatch(db);
    b.update(doc(db, "vitals/uB"), { h: hNow, t: tNow, e: eNow - eDrop, at: Date.now(), wk: k });
    return b;
  };
  await assertFails(vitWork(bob, 1, 3).commit()); // 일한 만큼만 내려가요 (3을 내리면 안 돼요)
  // 성능만 올리면 안 돼요 (같은 묶음의 일하기 기록이 없어요)
  await assertFails(updateDoc(labRef(bob), { fperf: 101 }));
  // 일하기 묶음: 기록과 성능이 같이 바뀌면 돼요
  const b1 = vitWork(bob, 1, 1);
  b1.update(labRef(bob), { fperf: 101 });
  await assertSucceeds(b1.commit());
  // 한 번 더 일하면서 성능을 두 번 올리면 안 돼요
  await assertFails(updateDoc(labRef(bob), { fperf: 103 }));
});
await t("일하기: 에너지가 없으면 일할 수 없어요", async () => {
  await coSeed();
  await labSeed({});
  await seed(jobSeed);
  await seed((d) => setDoc(doc(d, "vitals/uB"), { h: 60, t: 30, e: 0, at: Date.now(), deaths: 0 }));
  const bob = pw("uB", "bob");
  const b = writeBatch(bob);
  b.update(doc(bob, "vitals/uB"), { h: 60, t: 30, e: -1, at: Date.now(), wk: 1 });
  b.update(labRef(bob), { fperf: 101 });
  await assertFails(b.commit());
});
await t("닳기(베타): 에너지가 0이어도 두 배로 닳지 않고, 0 아래로 내려가지 않고, 0%여도 먹을 수 있어요", async () => {
  await itemSeed("uA", "uA", "p1", "water", 3);
  await seed((d) => setDoc(doc(d, "vitals/uA"), { h: 2, t: 90, e: 0, at: Date.now() - 5 * 3600e3, deaths: 0 }));
  const alice = pw("uA", "alice");
  const T = 5 * 3600e3;
  const tOnce = 90 - (T * 100) / 64800e3, tTwice = 90 - (2 * T * 100) / 64800e3;
  await assertFails(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: 0, t: tTwice + 20, e: 0 })); // 두 배 세기는 안 돼요
  await assertSucceeds(eatBatch(alice, "uA", { cid: "uA", pid: "p1", h: 0, t: tOnce + 20, e: 0 })); // 배고픔은 0에서 멈추고, 먹을 수 있어요
});

// 단톡방: 여러 명이 만들고, 멤버가 초대하고, 대화 아이디로 글을 보내요. 단톡방에서는 주고받기·요청을 못 해요
await t("단톡방: 여러 명과 이름으로 만들고, 멤버가 초대하고, 초대는 기존 멤버를 지우지 못해요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "profiles/uC"), { id: "carol", name: "캐럴", photo: "" }); await setDoc(doc(d, "users/uC"), { profile: { name: "캐럴", bio: "" } }).catch(() => {}); });
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  const gid = "g_" + "a".repeat(20);
  const made = { members: ["uA", "uB"], group: true, name: "우리 방", owner: "uA", last: "", lastFrom: "", lastAt: EPOCH, reads: {} };
  await assertFails(setDoc(doc(alice, "chats/g_short"), made)); // 아이디가 틀려요
  await assertFails(setDoc(doc(alice, "chats/" + gid), { ...made, owner: "uB" })); // 주인은 내가 돼야 해요
  await assertFails(setDoc(doc(alice, "chats/" + gid), { ...made, members: ["uB"] })); // 두 명 이상
  await assertSucceeds(setDoc(doc(alice, "chats/" + gid), made));
  await assertSucceeds(updateDoc(doc(alice, "chats/" + gid), { members: ["uA", "uB", "uC"] })); // 초대
  await assertFails(updateDoc(doc(alice, "chats/" + gid), { members: ["uA", "uC"] })); // 기존 멤버를 빼면 안 돼요
  await assertFails(updateDoc(doc(pw("uD", "dan"), "chats/" + gid), { members: ["uA", "uB", "uC", "uD"] })); // 멤버가 아니면 못 초대해요
});
await t("단톡방: 멤버는 이름과 사진을 바꾸고, 멤버가 아니거나 1:1 방이면 못 바꿔요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "chats/g_" + "b".repeat(20)), { members: ["uA", "uB"], group: true, name: "방", owner: "uA", last: "", lastFrom: "", lastAt: EPOCH, reads: {} }); });
  const gid = "g_" + "b".repeat(20);
  const alice = pw("uA", "alice"), bob = pw("uB", "bob");
  await assertSucceeds(updateDoc(doc(bob, "chats/" + gid), { name: "새 이름" }));
  await assertFails(updateDoc(doc(bob, "chats/" + gid), { name: "" }));
  await assertFails(updateDoc(doc(bob, "chats/" + gid), { name: "가".repeat(21) }));
  await assertSucceeds(updateDoc(doc(alice, "chats/" + gid), { photo: "" }));
  await assertSucceeds(updateDoc(doc(alice, "chats/" + gid), { photo: "data:image/jpeg;base64,AAAA" }));
  await assertFails(updateDoc(doc(alice, "chats/" + gid), { photo: "http://x.com/a.png" }));
  await assertFails(updateDoc(doc(alice, "chats/" + gid), { name: "x", photo: "" })); // 한 번에 하나만
  await assertFails(updateDoc(doc(pw("uD", "dan"), "chats/" + gid), { name: "침입" }));
});
await t("단톡방: 글은 대화 아이디로 보내고, 주고받기와 요청은 못 해요", async () => {
  const gid = "g_" + "b".repeat(20);
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "chats/" + gid), { members: ["uA", "uB", "uC"], group: true, name: "방", owner: "uA", last: "", lastFrom: "", lastAt: EPOCH, reads: {} }); });
  const alice = pw("uA", "alice");
  // 글을 보낼 때는 대화 문서의 마지막 글도 같은 묶음에서 바꿔요
  const msg = (o) => {
    const b = writeBatch(alice);
    b.set(doc(alice, `chats/${gid}/messages/${Math.random().toString(36).slice(2)}`), { from: "uA", at: serverTimestamp(), ...o });
    b.update(doc(alice, `chats/${gid}`), { last: "글", lastAt: serverTimestamp(), lastFrom: "uA" });
    return b.commit();
  };
  await assertSucceeds(msg({ type: "text", to: gid, text: "안녕" }));
  await assertFails(msg({ type: "text", to: "uB", text: "개인으로" })); // 단톡방에서는 대화 아이디로만
  await assertFails(msg({ type: "request", to: gid, amount: 5, done: false })); // 요청은 못 해요
});

console.log("\n[친구 초대]");
await t("친구 초대: 가입하는 묶음에서만 한 번 남기고, 친구가 3시간 플레이한 뒤 초대한 사람만 50 토큰을 한 번 받아요", async () => {
  await seed(async (d) => { await seedBase(d); await setDoc(doc(d, "profiles/uN"), { id: "newbie", name: "새친구", photo: "" }); });
  const nb = pw("uN", "newbie"), alice = pw("uA", "alice"), bob = pw("uB", "bob");
  const join = (by, withWallet = true) => { const b = writeBatch(nb); b.set(doc(nb, "invites/uN"), { by, at: serverTimestamp(), claimed: false }); if (withWallet) b.set(doc(nb, "wallets/uN"), { bal: 0, rate: 0, t: serverTimestamp(), wt: serverTimestamp(), op: { kind: "init" } }); return b; };
  await assertFails(join("uA", false).commit()); // 가입(지갑 만들기) 없이 따로는 못 남겨요
  await assertFails(join("uN").commit()); // 자기 자신은 안 돼요
  await assertFails(join("uX").commit()); // 없는 사람
  await assertSucceeds(join("uA").commit());
  await assertFails(setDoc(doc(nb, "invites/uN"), { by: "uB", at: serverTimestamp(), claimed: false })); // 다시 못 써요
  await assertSucceeds(getDocs(query(collection(alice, "invites"), where("by", "==", "uA"), limit(100))));
  await assertFails(getDocs(query(collection(bob, "invites"), where("by", "==", "uA"), limit(100))));
  await seed((d) => setDoc(doc(d, "wallets/uA"), { bal: 10, rate: 0, t: EPOCH, wt: EPOCH, op: { kind: "init" } }));
  const claim = (db, uid, amt = 50) => { const b = writeBatch(db); b.update(doc(db, "invites/uN"), { claimed: true }); b.update(doc(db, "wallets/" + uid), { bal: increment(amt), wt: serverTimestamp(), op: { kind: "invite", ref: "uN", amt } }); return b; };
  await assertFails(claim(alice, "uA").commit()); // 친구가 플레이한 적이 없어요
  await seed((d) => setDoc(doc(d, "presence/uN"), { at: EPOCH, play: 10799999 }));
  await assertFails(claim(alice, "uA").commit()); // 3시간에 1밀리초 모자라요
  await seed((d) => setDoc(doc(d, "presence/uN"), { at: EPOCH, play: 10800000 }));
  await assertFails(claim(bob, "uB").commit()); // 초대한 사람이 아니에요
  await assertFails(claim(alice, "uA", 500).commit()); // 50이 아니에요
  await assertFails(updateDoc(doc(alice, "invites/uN"), { claimed: true })); // 지갑 없이
  await assertSucceeds(claim(alice, "uA").commit());
  same((await getDoc(doc(alice, "wallets/uA"))).data().bal, 60);
  await sleep(2100);
  await assertFails(claim(alice, "uA").commit()); // 한 번만
});
await t("피드백: 로그인한 사람은 보내고, 관리자만 읽어요", async () => {
  await seed(seedBase);
  const a = pw("uA", "alice");
  const owner = env.authenticatedContext("uO", { email: "owner@money-sim.app", firebase: { sign_in_provider: "password" } }).firestore();
  await assertSucceeds(setDoc(doc(a, "feedback/f1"), { by: "uA", kind: "bug", text: "버그가 있어요", at: serverTimestamp() }));
  await assertFails(setDoc(doc(a, "feedback/f2"), { by: "uB", kind: "bug", text: "남인 척", at: serverTimestamp() }));
  await assertFails(setDoc(doc(a, "feedback/f3"), { by: "uA", kind: "bug", text: "가".repeat(1001), at: serverTimestamp() }));
  await assertFails(getDoc(doc(a, "feedback/f1")));
  await assertSucceeds(getDocs(query(collection(owner, "feedback"), limit(50))));
});
console.log("\n[베타 종료]");
await t("베타 종료: 관리자만 시작하고, 그동안만 모든 문서를 지우며, 끝나면 잠기고, 관리자가 다시 시작하면 또 지워요", async () => {
  await seed(seedBase);
  await seed(async (db) => {
    await setDoc(doc(db, "phones/h1"), { uid: "uA", at: 1 });
    await setDoc(doc(db, "verified/uA"), { at: 1, tail: "5678" });
    await setDoc(doc(db, "otp/uA"), { h: "x" });
    await setDoc(doc(db, "otpday/2026-11-26"), { n: 3 });
    await setDoc(doc(db, "bag/uA"), { items: ["cap"] });
  });
  const owner = env.authenticatedContext("uO", { email: "owner@money-sim.app", firebase: { sign_in_provider: "password" } }).firestore();
  const alice = pw("uA", "alice");
  await assertFails(deleteDoc(doc(owner, "profiles/uA"))); // 시작 전에는 못 지워요
  await assertFails(deleteDoc(doc(owner, "phones/h1")));
  await assertFails(setDoc(doc(alice, "meta/beta"), { state: "wiping", at: serverTimestamp() })); // 관리자만
  await assertSucceeds(setDoc(doc(owner, "meta/beta"), { state: "wiping", at: serverTimestamp() }));
  await assertFails(deleteDoc(doc(alice, "profiles/uA"))); // 다른 사람은 여전히 못 지워요
  await assertSucceeds(getDocs(query(collection(owner, "wallets"), limit(300))));
  await assertSucceeds(deleteDoc(doc(owner, "profiles/uA")));
  await assertSucceeds(deleteDoc(doc(owner, "chats/uA_uB")));
  for (const p of ["phones/h1", "verified/uA", "otp/uA", "otpday/2026-11-26", "bag/uA"]) await assertSucceeds(deleteDoc(doc(owner, p))); // 전화번호 인증 기록도 같이 지워져요
  await assertSucceeds(updateDoc(doc(owner, "meta/beta"), { state: "done", at: serverTimestamp() }));
  await assertFails(deleteDoc(doc(owner, "profiles/uB"))); // 끝난 뒤에는 못 지워요
  await assertFails(updateDoc(doc(alice, "meta/beta"), { state: "wiping", at: serverTimestamp() })); // 다른 사람은 다시 시작 못 해요
  await assertFails(updateDoc(doc(owner, "meta/beta"), { state: "other", at: serverTimestamp() }));
  await assertSucceeds(updateDoc(doc(owner, "meta/beta"), { state: "wiping", at: serverTimestamp() })); // 관리자가 다시 시작
  await assertSucceeds(deleteDoc(doc(owner, "profiles/uB"))); // 다시 지울 수 있어요
  await assertSucceeds(updateDoc(doc(owner, "meta/beta"), { state: "done", at: serverTimestamp() }));
});
console.log(`\n${pass}개 통과, ${fails.length}개 실패`);
if (fails.length) console.log("실패:", fails.join(" / "));
await env.cleanup();
process.exit(fails.length ? 1 : 0);
