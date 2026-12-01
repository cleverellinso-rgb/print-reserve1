// 3D 프린터 예약웹 — 1단계 (로그인·가입, 달력, 시간표, 예약/취소, 내 정보)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, collection, query, where, onSnapshot,
  runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = getFirestore(fb);

/* ============ 설정값 ============ */
const SLOT = 10;                 // 10분 단위
const DAY_START = 6 * 60;        // 06:00부터 예약 가능
const DAY_END_VIEW = 24 * 60;    // 시간표는 24:00까지 보여줌
const NIGHT_MARGIN = 4 * 60;     // 일과 종료 + 4시간 넘으면 밤샘
const MIN = 60 * 1000;

/* ============ 상태 ============ */
const S = {
  user: null, profile: null,
  view: "cal", month: firstOfMonth(new Date()), date: ymd(new Date()),
  dayRes: [], monthRes: [], myRes: new Map(),
  printers: { p1: true, p2: true },
  sel: null,            // { printer, start, end } 분 단위(그 날 00:00 기준, end는 다음 날로 넘어가면 1440 이상)
  selWaitingEnd: false,
  anon: false, sheetOpen: false, busy: false, editingId: null, extendOnly: false,
  signupRole: "student",
  unsub: {}
};

/* ============ 유틸 ============ */
function pad(n) { return String(n).padStart(2, "0"); }
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseYmd(s) { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); }
function firstOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function hm(min) { const m = ((min % 1440) + 1440) % 1440; return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; }
function toMin(str) { const [h, m] = str.split(":").map(Number); return h * 60 + m; }
function msOf(dateStr, min) { return parseYmd(dateStr).getTime() + min * MIN; }
function esc(v) { return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function isWeekend(dateStr) { const w = parseYmd(dateStr).getDay(); return w === 0 || w === 6; }
const WD = ["일", "월", "화", "수", "목", "금", "토"];
function dateLabel(dateStr) { const d = parseYmd(dateStr); return `${d.getMonth() + 1}월 ${d.getDate()}일 (${WD[d.getDay()]})`; }
function fmtRange(r) {
  const s = new Date(r.startMs), e = new Date(r.endMs);
  const sameDay = ymd(s) === ymd(e);
  return `${hm(s.getHours() * 60 + s.getMinutes())} – ${sameDay ? "" : "다음 날 "}${hm(e.getHours() * 60 + e.getMinutes())}`;
}
// 일과 종료 시각(분). 2단계에서 단축일 설정을 반영할 예정
function dayEndMin(dateStr) { return parseYmd(dateStr).getDay() === 4 ? 15 * 60 + 20 : 16 * 60 + 20; }
function displayName(p) { return p.role === "teacher" ? `${p.name} 쌤` : `${p.studentNo} ${p.name}`; }
function isAdmin(p) { return !!(p && (p.creator || p.adminTeacher || p.studentAdmin)); }
function daysSpanned(startMs, endMs) {
  const out = []; let d = parseYmd(ymd(new Date(startMs)));
  const last = ymd(new Date(endMs - 1));
  while (true) { const s = ymd(d); out.push(s); if (s === last) break; d = addDays(d, 1); }
  return out;
}
let toastTimer;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

/* ============ 아이콘 (직접 그린 SVG, 색은 currentColor) ============ */
const I = {
  cal: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
  msg: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 17H10l-5 4v-4.5A1.5 1.5 0 0 1 3.5 15V6.5A1.5 1.5 0 0 1 5 5z"/></svg>',
  notice: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10v4a1 1 0 0 0 1 1h2l6 4V5L7 9H5a1 1 0 0 0-1 1z"/><path d="M16.5 9a4 4 0 0 1 0 6"/><path d="M19 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
  admin: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7.5 3v5.5c0 4.4-3.2 8.2-7.5 9.5-4.3-1.3-7.5-5.1-7.5-9.5V6z"/><path d="M9 12l2 2 4-4"/></svg>',
  me: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="4"/><path d="M4.5 20.5c1.5-3.8 4.3-5.5 7.5-5.5s6 1.7 7.5 5.5"/></svg>',
  logo: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4h10v5H7z"/><path d="M10 9l2 3 2-3"/><path d="M5 20h14"/><path d="M8 16h8"/></svg>',
  left: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  right: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  ban: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#B42318" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>'
};

/* ============ 로그인 흐름 ============ */
onAuthStateChanged(auth, async (u) => {
  Object.values(S.unsub).forEach(f => f && f()); S.unsub = {};
  S.user = u; S.profile = null;
  if (!u) return render();
  const snap = await getDoc(doc(db, "users", u.uid));
  S.profile = snap.exists() ? snap.data() : null;
  if (S.profile) startListeners();
  render();
});

function startListeners() {
  S.unsub.printers = onSnapshot(doc(db, "settings", "printers"), s => {
    S.printers = s.exists() ? { p1: s.data().p1 !== false, p2: s.data().p2 !== false } : { p1: true, p2: true };
    render();
  });
  S.unsub.mine = onSnapshot(collection(db, "users", S.user.uid, "myReservations"), s => {
    S.myRes = new Map(s.docs.map(d => [d.id, d.data()]));
    render();
  });
  S.unsub.profile = onSnapshot(doc(db, "users", S.user.uid), s => { if (s.exists()) { S.profile = s.data(); render(); } });
  watchMonth(); watchDay();
}
function watchMonth() {
  S.unsub.month && S.unsub.month();
  const from = S.month.getTime(), to = new Date(S.month.getFullYear(), S.month.getMonth() + 1, 1).getTime();
  S.unsub.month = onSnapshot(query(collection(db, "reservations"), where("startMs", ">=", from - 86400000), where("startMs", "<", to)), s => {
    S.monthRes = s.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.status === "confirmed" || r.status === "pending");
    if (S.view === "cal") render();
  });
}
function watchDay() {
  S.unsub.day && S.unsub.day();
  S.unsub.day = onSnapshot(query(collection(db, "reservations"), where("days", "array-contains", S.date)), s => {
    S.dayRes = s.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.status === "confirmed" || r.status === "pending");
    if (S.view === "day") render();
  });
}

/* ============ 화면 그리기 ============ */
function render() {
  const app = document.getElementById("app");
  if (!S.user) { app.innerHTML = loginView(); return; }
  if (!S.profile) { app.innerHTML = signupView(); return; }
  if (S.profile.role === "teacher" && !S.profile.approved && !isAdmin(S.profile)) { app.innerHTML = teacherWaitView(); return; }
  const keepScroll = document.querySelector(".tt-scroll")?.scrollTop;
  app.innerHTML = `<div class="shell">${navView()}<div class="page">${pageView()}</div></div>`;
  const sc = document.querySelector(".tt-scroll");
  if (sc) sc.scrollTop = keepScroll ?? defaultScroll();
}
function defaultScroll() {
  const now = new Date();
  const base = S.date === ymd(now) ? now.getHours() * 60 + now.getMinutes() - 60 : 12 * 60;
  return Math.max(0, (base - DAY_START) / SLOT) * 16;
}

function loginView() {
  return `<div class="center"><div class="card">
    <h1>3D 프린터 예약</h1>
    <p>학교 3D 프린터 2대를 10분 단위로 예약해요. 구글 계정으로 로그인하세요.</p>
    <button class="btn primary block" data-act="login">구글로 로그인</button>
  </div></div>`;
}

const RULES = [
  "출력이 끝나면 바로 회수해요.",
  "못 가면 다음 예약자에게 부탁 메시지를 보내요.",
  "일과 종료 4시간 뒤(월·화·수·금 20:20, 목 19:20)를 넘기면 선생님 승인이 필요해요.",
  "못 쓰게 되면 바로 취소해요."
];
function signupView() {
  const st = S.signupRole === "student";
  return `<div class="center"><form class="card" data-form="signup">
    <h1>처음 오셨네요</h1>
    <p>한 번만 입력하면 돼요.</p>
    <div class="seg" role="group" aria-label="구분">
      <button type="button" data-act="role" data-v="student" aria-pressed="${st}">학생</button>
      <button type="button" data-act="role" data-v="teacher" aria-pressed="${!st}">선생님</button>
    </div>
    ${st ? `<label class="field">학번 (4자리, 예: 2807 = 2학년 8반 7번)
      <input name="studentNo" inputmode="numeric" pattern="[1-3][0-9][0-9]{2}" maxlength="4" required placeholder="2807"></label>` : ""}
    <label class="field">이름${st ? "" : " (본명)"}
      <input name="name" required maxlength="20" placeholder="${st ? "김소율" : "홍길동"}"></label>
    ${st ? "" : `<p>선생님 계정은 관리자 선생님이 승인하면 사용할 수 있어요.</p>`}
    <div class="rules"><strong>주의사항</strong><ol>${RULES.map(r => `<li>${esc(r)}</li>`).join("")}</ol></div>
    <label class="check"><input type="checkbox" name="agree" required> 확인했어요</label>
    <button class="btn primary block" type="submit">시작하기</button>
  </form></div>`;
}
function teacherWaitView() {
  return `<div class="center"><div class="card">
    <h1>승인 기다리는 중</h1>
    <p>${esc(S.profile.name)} 쌤 계정은 관리자 선생님이 승인하면 사용할 수 있어요.</p>
    <button class="btn" data-act="logout">로그아웃</button>
  </div></div>`;
}

function navView() {
  const items = [["cal", "달력", I.cal], ["msg", "메시지", I.msg], ["notice", "안내", I.notice]];
  if (isAdmin(S.profile)) items.push(["admin", "관리자", I.admin]);
  const cur = S.view === "day" ? "cal" : S.view;
  return `<nav class="nav" aria-label="메뉴"><div class="logo">${I.logo}</div>
    ${items.map(([k, l, ic]) => `<button data-act="go" data-v="${k}" aria-label="${l}" ${cur === k ? 'aria-current="page"' : ""}>${ic}<span class="lbl">${l}</span></button>`).join("")}
    <button class="me" data-act="go" data-v="me" aria-label="내 정보" ${cur === "me" ? 'aria-current="page"' : ""}>${I.me}<span class="lbl">내 정보</span></button>
  </nav>`;
}
function pageView() {
  if (S.view === "cal") return calView();
  if (S.view === "day") return dayView();
  if (S.view === "me") return meView();
  const names = { msg: "메시지", notice: "안내", admin: "관리자" };
  return `<div class="head"><h1>${names[S.view]}</h1></div><p class="empty">다음 단계에서 만들어요.</p>`;
}

/* ---------- 달력 ---------- */
function calView() {
  const m = S.month, today = ymd(new Date());
  const start = addDays(m, -m.getDay());
  const usage = {}; // date -> {1: 분, 2: 분}
  for (const r of S.monthRes) {
    for (const day of r.days || []) {
      const ds = msOf(day, DAY_START), de = msOf(day, DAY_END_VIEW);
      const mins = Math.max(0, Math.min(r.endMs, de) - Math.max(r.startMs, ds)) / MIN;
      usage[day] = usage[day] || { 1: 0, 2: 0 };
      usage[day][r.printer] += mins;
    }
  }
  const cells = [];
  const daysInMonth = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const cellCount = Math.ceil((m.getDay() + daysInMonth) / 7) * 7;
  for (let i = 0; i < cellCount; i++) {
    const d = addDays(start, i), ds = ymd(d);
    const other = d.getMonth() !== m.getMonth();
    const closed = other || d.getDay() === 0 || d.getDay() === 6;
    const cls = ["day", d.getDay() === 0 ? "sun" : "", d.getDay() === 6 ? "sat" : "", other ? "other" : "", closed ? "closed" : "", ds === today ? "today" : ""].join(" ");
    const u = usage[ds] || { 1: 0, 2: 0 }, full = DAY_END_VIEW - DAY_START;
    const bar = n => `<span class="bar">${n}<b><i style="width:${Math.min(100, Math.round(u[n] / full * 100))}%"></i></b></span>`;
    cells.push(closed
      ? `<div class="${cls}" aria-disabled="true"><span class="n">${d.getDate()}</span></div>`
      : `<button class="${cls}" data-act="openDay" data-v="${ds}" aria-label="${dateLabel(ds)} 시간표 보기"><span class="n">${d.getDate()}</span><span class="bars">${bar(1)}${bar(2)}</span></button>`);
  }
  return `<div class="head">
      <button class="iconbtn" data-act="month" data-v="-1" aria-label="이전 달">${I.left}</button>
      <h1>${m.getFullYear()}년 ${m.getMonth() + 1}월</h1>
      <button class="iconbtn" data-act="month" data-v="1" aria-label="다음 달">${I.right}</button>
      <button class="btn" style="height:36px" data-act="thisMonth">오늘</button>
      <div class="right"><span class="legend"><i style="width:24px;height:6px;background:var(--accent)"></i>예약 찬 정도</span><span class="legend"><i style="background:#ECEEF2"></i>휴일 · 예약 불가</span></div>
    </div>
    <section class="cal" aria-label="달력"><div class="wd">${WD.map(w => `<span>${w}</span>`).join("")}</div><div class="grid">${cells.join("")}</div></section>`;
}

/* ---------- 시간표 ---------- */
function dayView() {
  const ds = S.date, slotPx = 16, now = Date.now();
  const total = (DAY_END_VIEW - DAY_START) / SLOT;
  const top = ms => ((ms - msOf(ds, DAY_START)) / MIN) / SLOT * slotPx;
  let hours = "";
  for (let h = 6; h <= 24; h++) hours += `<span style="top:${(h * 60 - DAY_START) / SLOT * slotPx}px">${pad(h)}:00</span>`;

  const col = (p) => {
    const on = S.printers["p" + p];
    let slots = "";
    for (let i = 0; i < total; i++) {
      const min = DAY_START + i * SLOT, past = msOf(ds, min) + SLOT * MIN <= now;
      slots += `<button class="slot${past ? " past" : ""}" style="top:${i * slotPx}px" data-act="slot" data-p="${p}" data-m="${min}" ${past || !on ? "disabled" : ""} aria-label="프린터${p} ${hm(min)}"></button>`;
    }
    const blocks = S.dayRes.filter(r => r.printer === p).map(r => {
      const vs = Math.max(r.startMs, msOf(ds, DAY_START)), ve = Math.min(r.endMs, msOf(ds, DAY_END_VIEW));
      if (ve <= vs) return "";
      const mine = S.myRes.has(r.id);
      const cls = ["blk", mine ? "mine" : "", r.status === "pending" ? "pending" : ""].join(" ");
      const label = mine && r.anon ? `${esc(r.display)} (나)` : mine ? `${esc(r.display)} (나)` : esc(r.display);
      return `<div class="${cls}" style="top:${top(vs)}px;height:${Math.max(slotPx, top(ve) - top(vs))}px">
        <strong>${label}</strong><span class="t">${fmtRange(r)}</span>
        ${r.status === "pending" ? `<span class="chip amber">밤샘 · 승인 대기</span>` : ""}
        ${mine && r.endMs > now ? `<div class="acts">${r.startMs > now ? `<button data-act="edit" data-v="${r.id}">수정</button>` : ""}<button data-act="extend" data-v="${r.id}">연장</button><button data-act="cancel" data-v="${r.id}">취소</button></div>` : ""}
      </div>`;
    }).join("");
    let sel = "";
    if (S.sel && S.sel.printer === p) {
      const sTop = (S.sel.start - DAY_START) / SLOT * slotPx, sH = (Math.min(S.sel.end, DAY_END_VIEW) - S.sel.start) / SLOT * slotPx;
      sel = `<div class="sel${sH < 40 ? " small" : ""}" style="top:${sTop}px;height:${sH}px"><span>${S.selWaitingEnd ? `${hm(S.sel.start)}부터 · 끝 칸을 누르세요` : `${hm(S.sel.start)} – ${hm(S.sel.end)}`}</span></div>`;
    }
    return `<div class="tt-col${on ? "" : " off"}" style="height:${total * slotPx}px">${slots}${blocks}${sel}</div>`;
  };

  const endMin = dayEndMin(ds);
  const line = (min, cls, txt) => min >= DAY_START && min <= DAY_END_VIEW ? `<div class="hline ${cls}" style="top:${(min - DAY_START) / SLOT * slotPx}px"><span>${txt}</span></div>` : "";
  const nowD = new Date(), nowLine = ds === ymd(nowD) ? line(nowD.getHours() * 60 + nowD.getMinutes(), "now", "지금") : "";

  const ph = p => `<div class="ph">프린터${p}<span class="dot ${S.printers["p" + p] ? "on" : "off"}" role="img" aria-label="${S.printers["p" + p] ? "사용 가능" : "사용 불가"}"></span></div>`;
  return `<div class="tt-wrap"><div class="tt-main">
      <div class="head">
        <button class="iconbtn" data-act="go" data-v="cal" aria-label="달력으로">${I.left}<span class="sr">달력</span></button>
        <button class="iconbtn" data-act="day" data-v="-1" aria-label="이전 날">${I.left}</button>
        <h1>${dateLabel(ds)}</h1>
        <button class="iconbtn" data-act="day" data-v="1" aria-label="다음 날">${I.right}</button>
        <div class="right">
          <span class="legend"><i style="background:var(--accent-soft);border:1px solid var(--accent)"></i>내 예약</span>
          <span class="legend"><i style="background:#fff;border:1px solid var(--line2)"></i>다른 예약</span>
          <span class="legend"><i style="background:var(--amber-soft);border:1px dashed var(--amber)"></i>밤샘 · 승인 대기</span>
        </div>
      </div>
      <section class="tt" aria-label="프린터별 시간표">
        <div class="tt-cols"><span></span>${ph(1)}${ph(2)}</div>
        <div class="tt-scroll"><div class="tt-grid">
          <div class="tt-gutter">${hours}</div>${col(1)}${col(2)}
          ${line(endMin, "end", `종료 ${hm(endMin)}`)}${line(endMin + NIGHT_MARGIN, "night", `밤샘 ${hm(endMin + NIGHT_MARGIN)}`)}${nowLine}
        </div></div>
      </section>
    </div>${panelView()}</div>`;
}

/* ---------- 예약창 ---------- */
function selCheck() {
  if (!S.sel) return { ok: false, msg: "시간표에서 시작 칸 → 끝 칸을 누르거나 직접 입력하세요.", kind: "ok" };
  const { printer, start, end } = S.sel, ds = S.date;
  const sMs = msOf(ds, start), eMs = msOf(ds, end);
  if (!S.printers["p" + printer]) return { ok: false, msg: "사용할 수 없는 프린터예요.", kind: "err" };
  if (isWeekend(ds)) return { ok: false, msg: "주말에는 예약할 수 없어요.", kind: "err" };
  if (start < DAY_START) return { ok: false, msg: "06:00부터 예약할 수 있어요.", kind: "err" };
  if (eMs <= sMs) return { ok: false, msg: "끝나는 시각이 시작보다 뒤여야 해요.", kind: "err" };
  if (S.extendOnly) {
    const orig = S.dayRes.find(r => r.id === S.editingId);
    if (orig && eMs <= orig.endMs) return { ok: false, msg: `지금 끝나는 시각(${hm(new Date(orig.endMs).getHours() * 60 + new Date(orig.endMs).getMinutes())})보다 뒤로 골라주세요. 시간표에서 끝 칸을 누르거나 종료를 입력하세요.`, kind: "err" };
    if (eMs <= Date.now()) return { ok: false, msg: "이미 지난 시각이에요.", kind: "err" };
  } else if (sMs < Date.now() - SLOT * MIN) return { ok: false, msg: "지난 시간은 예약할 수 없어요.", kind: "err" };
  const clash = S.dayRes.some(r => r.id !== S.editingId && r.printer === printer && r.startMs < eMs && r.endMs > sMs);
  if (clash) return { ok: false, msg: S.extendOnly ? "뒤 예약과 겹쳐요. 뒤 예약자에게 양해를 구하는 연장 요청은 3단계(메시지)에서 생겨요." : "다른 예약과 겹쳐요. (대기 걸기는 3단계에서 생겨요)", kind: "err" };
  const limit = msOf(ds, dayEndMin(ds) + NIGHT_MARGIN);
  if (eMs > limit) return { ok: true, night: true, msg: `밤샘 출력이에요. ${hm(dayEndMin(ds) + NIGHT_MARGIN)} 넘게 출력돼서 선생님 승인 후 확정돼요.`, kind: "warn" };
  return { ok: true, msg: `바로 확정돼요. 밤샘 기준(${hm(dayEndMin(ds) + NIGHT_MARGIN)}) 전에 끝나요.`, kind: "ok" };
}
function panelView() {
  const chk = selCheck(), sel = S.sel;
  const dur = sel ? sel.end - sel.start : 0;
  const pBtn = p => {
    const on = S.printers["p" + p], pressed = (sel?.printer ?? (S.printers["p" + S.pickedPrinter] ? S.pickedPrinter : firstOnPrinter())) === p;
    return `<button type="button" data-act="pickPrinter" data-v="${p}" aria-pressed="${on && pressed}" ${on ? "" : "disabled"}>${on ? "" : I.ban}프린터${p}</button>`;
  };
  const collapsed = !sel && !S.sheetOpen;
  return `<aside class="panel${collapsed ? " collapsed" : ""}" aria-label="예약창">
    <button class="sheet-handle" data-act="sheet" aria-label="예약창 펼치기/접기"></button>
    <div class="between"><div><h2>${S.extendOnly ? "예약 연장" : S.editingId ? "예약 수정" : "예약하기"}</h2><p class="sub">${dateLabel(S.date)}</p></div>${S.editingId ? `<button class="btn" style="height:36px" data-act="editCancel">그만</button>` : ""}</div>
    <div class="seg" role="group" aria-label="프린터">${pBtn(1)}${pBtn(2)}</div>
    <div class="row2">
      <label class="field">시작<input type="time" step="600" min="06:00" data-input="start" value="${sel ? hm(sel.start) : ""}" ${S.extendOnly ? "disabled" : ""}></label>
      <label class="field">종료${sel && sel.end > 1440 ? " (다음 날)" : ""}<input type="time" step="600" data-input="end" value="${sel ? hm(sel.end) : ""}"></label>
    </div>
    <p class="hint">${sel ? `출력 시간 ${Math.floor(dur / 60)}시간 ${dur % 60}분 · ` : ""}10분 단위 · 종료가 시작보다 이르면 다음 날로 계산돼요</p>
    <div>
      <div class="between"><span style="font-size:14px;font-weight:500">익명으로 예약</span>
        <button class="switch" role="switch" aria-checked="${S.anon}" aria-label="익명으로 예약" data-act="anon"></button></div>
      <p class="hint" style="margin:6px 0 0">시간표에 <strong>${S.anon ? "익명" : esc(displayName(S.profile))}</strong>(으)로 보여요. 익명이어도 제작자는 실명을 확인할 수 있어요.</p>
    </div>
    <div class="status ${chk.kind}">${esc(chk.msg)}</div>
    <div class="caution"><strong style="color:var(--ink)">주의사항</strong><ul>${RULES.slice(0, 3).map(r => `<li>${esc(r)}</li>`).join("")}</ul></div>
    <button class="btn primary block grow" data-act="reserve" ${chk.ok && !S.busy ? "" : "disabled"}>${S.busy ? "저장 중…" : sel ? S.extendOnly ? `${hm(sel.end)}까지 연장` : `${hm(sel.start)} – ${hm(sel.end)} ${S.editingId ? "으로 수정" : "예약하기"}` : "예약하기"}</button>
  </aside>`;
}
function firstOnPrinter() { return S.printers.p1 ? 1 : S.printers.p2 ? 2 : 1; }

/* ---------- 내 정보 ---------- */
function meView() {
  const p = S.profile, st = p.role === "student";
  const mine = [...S.myRes.entries()].map(([id, r]) => ({ id, ...r })).filter(r => r.endMs > Date.now()).sort((a, b) => a.startMs - b.startMs);
  const roles = [p.creator && "제작자", p.adminTeacher && "선생님 관리자", p.studentAdmin && "학생 관리자"].filter(Boolean).join(" · ");
  return `<div class="head"><h1>내 정보</h1></div><div class="me-page" style="display:flex;flex-direction:column;gap:16px">
    <form class="card" data-form="profile">
      <h1 style="font-size:18px">${esc(displayName(p))}</h1>
      ${roles ? `<p>${esc(roles)}</p>` : ""}
      ${st ? `<label class="field">학번 (학년이 바뀌면 고쳐주세요)<input name="studentNo" inputmode="numeric" pattern="[1-3][0-9][0-9]{2}" maxlength="4" required value="${esc(p.studentNo)}"></label>` : ""}
      <label class="field">이름<input name="name" required maxlength="20" value="${esc(p.name)}"></label>
      <button class="btn primary" type="submit">저장</button>
    </form>
    <section class="card"><h1 style="font-size:18px">다가오는 내 예약</h1>
      <div class="list">${mine.length ? mine.map(r => `<div class="it"><span class="grow"><strong>프린터${r.printer}</strong> · ${dateLabel(ymd(new Date(r.startMs)))} ${fmtRange(r)}${r.anon ? " · 익명" : ""}</span>
        <button class="btn" style="height:36px" data-act="openDay" data-v="${ymd(new Date(r.startMs))}">보기</button></div>`).join("") : `<p class="empty">예약이 없어요.</p>`}</div>
    </section>
    <button class="btn" data-act="logout" style="max-width:520px">로그아웃</button>
  </div>`;
}

/* ============ 동작 ============ */
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act, v = el.dataset.v;
  try {
    if (act === "login") await signInWithPopup(auth, new GoogleAuthProvider());
    else if (act === "logout") await signOut(auth);
    else if (act === "role") { S.signupRole = v; render(); }
    else if (act === "go") { S.view = v; S.sel = null; S.editingId = null; S.extendOnly = false; render(); }
    else if (act === "month") { S.month = new Date(S.month.getFullYear(), S.month.getMonth() + Number(v), 1); watchMonth(); render(); }
    else if (act === "thisMonth") { S.month = firstOfMonth(new Date()); watchMonth(); render(); }
    else if (act === "openDay") { S.date = v; S.view = "day"; S.sel = null; S.editingId = null; S.extendOnly = false; S.selWaitingEnd = false; watchDay(); render(); }
    else if (act === "day") {
      let d = addDays(parseYmd(S.date), Number(v));
      while (d.getDay() === 0 || d.getDay() === 6) d = addDays(d, Number(v));
      S.date = ymd(d); S.sel = null; S.editingId = null; S.extendOnly = false; watchDay(); render();
    }
    else if (act === "slot") onSlot(Number(el.dataset.p), Number(el.dataset.m));
    else if (act === "pickPrinter") { const p = Number(v); S.sel = S.sel ? { ...S.sel, printer: p } : null; S.pickedPrinter = p; render(); }
    else if (act === "anon") { S.anon = !S.anon; render(); }
    else if (act === "sheet") { S.sheetOpen = !S.sheetOpen; render(); }
    else if (act === "reserve") await reserve();
    else if (act === "edit" || act === "extend") {
      const r = S.dayRes.find(x => x.id === v); if (!r) return;
      S.extendOnly = act === "extend";
      const base = msOf(S.date, 0);
      S.editingId = v; S.anon = !!r.anon; S.sheetOpen = true; S.selWaitingEnd = false;
      // 수정은 그 예약이 시작하는 날짜 화면에서
      if (ymd(new Date(r.startMs)) !== S.date) { S.date = ymd(new Date(r.startMs)); watchDay(); }
      const b = msOf(S.date, 0);
      S.sel = { printer: r.printer, start: (r.startMs - b) / MIN, end: (r.endMs - b) / MIN };
      render();
    }
    else if (act === "editCancel") { S.editingId = null; S.extendOnly = false; S.sel = null; render(); }
    else if (act === "cancel") { if (confirm("이 예약을 취소할까요?")) await cancelRes(v); }
  } catch (err) { console.error(err); toast(err.message || "문제가 생겼어요. 다시 시도해 주세요."); S.busy = false; render(); }
});

function onSlot(p, min) {
  if (S.extendOnly && S.sel) { if (p === S.sel.printer && min + SLOT > S.sel.start) { S.sel.end = min + SLOT; render(); } return; }
  if (!S.sel || S.sel.printer !== p || !S.selWaitingEnd) {
    S.sel = { printer: p, start: min, end: min + SLOT }; S.selWaitingEnd = true;
  } else {
    if (min >= S.sel.start) S.sel.end = min + SLOT; else { S.sel.start = min; }
    S.selWaitingEnd = false;
  }
  S.sheetOpen = true; render();
}

document.addEventListener("change", (e) => {
  const k = e.target.dataset.input; if (!k || !e.target.value) return;
  const v = toMin(e.target.value);
  const p = S.sel?.printer ?? S.pickedPrinter ?? firstOnPrinter();
  const cur = S.sel || { printer: p, start: v, end: v + 60 };
  if (k === "start") { cur.start = v; if (cur.end - 1440 >= v) cur.end -= 1440; }
  else { cur.end = v <= cur.start ? v + 1440 : v; }
  if (cur.end <= cur.start) cur.end += 1440;
  S.sel = cur; S.selWaitingEnd = false; render();
});

document.addEventListener("submit", async (e) => {
  const f = e.target.closest("[data-form]"); if (!f) return;
  e.preventDefault();
  const data = Object.fromEntries(new FormData(f));
  try {
    if (f.dataset.form === "signup") {
      const prof = { role: S.signupRole, name: data.name.trim(), createdAt: serverTimestamp(), agreedRules: true };
      if (S.signupRole === "student") prof.studentNo = data.studentNo.trim();
      else prof.approved = false;
      await setDoc(doc(db, "users", S.user.uid), prof);
      S.profile = (await getDoc(doc(db, "users", S.user.uid))).data();
      startListeners(); render();
    } else if (f.dataset.form === "profile") {
      const upd = { name: data.name.trim() };
      if (S.profile.role === "student") upd.studentNo = data.studentNo.trim();
      await updateDoc(doc(db, "users", S.user.uid), upd);
      toast("저장했어요");
    }
  } catch (err) { console.error(err); toast("저장하지 못했어요. 입력값을 확인해 주세요."); }
});

/* ============ 예약 / 취소 ============
   겹침 방지 원리: 프린터·날짜마다 "잠금 문서"(locks/p1_2026-12-02)에 그날 잡힌 시간 목록을 둬.
   트랜잭션 안에서 잠금 문서를 읽고 → 겹치는지 확인하고 → 내 시간을 추가해.
   두 사람이 동시에 눌러도 Firestore가 한 명을 다시 시도시키니까 둘 다 잡히는 일은 없어. */
function lockRefs(printer, days) { return days.map(d => doc(db, "locks", `p${printer}_${d}`)); }

async function reserve() {
  const chk = selCheck(); if (!chk.ok) return;
  S.busy = true; render();
  const { printer, start, end } = S.sel;
  const startMs = msOf(S.date, start), endMs = msOf(S.date, end);
  const days = daysSpanned(startMs, endMs);
  if (days.length > 4) throw new Error("한 번에 너무 긴 예약이에요. 나눠서 예약해 주세요.");
  const real = displayName(S.profile);
  if (S.editingId) { await saveEdit({ printer, startMs, endMs, days, night: chk.night, real }); return; }
  const resRef = doc(collection(db, "reservations"));
  const refs = lockRefs(printer, days);
  await runTransaction(db, async (tx) => {
    const locks = await Promise.all(refs.map(r => tx.get(r)));
    const items = locks.map(l => (l.exists() ? l.data().items || [] : []));
    if (items.some(list => list.some(it => it.s < endMs && it.e > startMs))) throw new Error("방금 다른 사람이 그 시간을 예약했어요.");
    tx.set(resRef, {
      printer, startMs, endMs, days,
      display: S.anon ? "익명" : real, anon: S.anon,
      status: chk.night ? "pending" : "confirmed", createdAt: serverTimestamp()
    });
    tx.set(doc(db, "reservations", resRef.id, "private", "owner"), { uid: S.user.uid, realName: real });
    tx.set(doc(db, "users", S.user.uid, "myReservations", resRef.id), { printer, startMs, endMs, anon: S.anon });
    refs.forEach((r, i) => tx.set(r, { items: [...items[i], { id: resRef.id, s: startMs, e: endMs }] }));
  });
  S.busy = false; S.sel = null; S.selWaitingEnd = false;
  toast(chk.night ? "예약했어요. 선생님 승인을 기다려요." : "예약했어요");
  render();
}

// 예약 수정: 원래 시간을 잠금 목록에서 빼고 새 시간을 넣는 걸 한 트랜잭션에서 처리
async function saveEdit({ printer, startMs, endMs, days, night, real }) {
  const id = S.editingId;
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "reservations", id);
    const snap = await tx.get(ref);
    if (!snap.exists() || !["confirmed", "pending"].includes(snap.data().status)) throw new Error("이미 취소된 예약이에요.");
    const old = snap.data();
    if (S.extendOnly) {
      if (startMs !== old.startMs || printer !== old.printer || endMs <= old.endMs) throw new Error("연장은 끝나는 시각만 늦출 수 있어요.");
      if (old.endMs <= Date.now()) throw new Error("이미 끝난 예약이에요.");
    } else if (old.startMs <= Date.now()) throw new Error("이미 시작한 예약은 수정할 수 없어요.");
    const keyOf = (p, d) => `p${p}_${d}`;
    const keys = [...new Set([...old.days.map(d => keyOf(old.printer, d)), ...days.map(d => keyOf(printer, d))])];
    const refs = keys.map(k => doc(db, "locks", k));
    const locks = await Promise.all(refs.map(r => tx.get(r)));
    const lists = locks.map(l => (l.exists() ? l.data().items || [] : []).filter(it => it.id !== id));
    const newKeys = new Set(days.map(d => keyOf(printer, d)));
    keys.forEach((k, i) => {
      if (newKeys.has(k) && lists[i].some(it => it.s < endMs && it.e > startMs)) throw new Error("다른 예약과 겹쳐요.");
    });
    tx.update(ref, S.extendOnly
      ? { endMs, days, status: night ? "pending" : old.status, updatedAt: serverTimestamp() }
      : { printer, startMs, endMs, days, display: S.anon ? "익명" : real, anon: S.anon, status: night ? "pending" : "confirmed", updatedAt: serverTimestamp() });
    tx.set(doc(db, "users", S.user.uid, "myReservations", id), { printer, startMs, endMs, anon: S.extendOnly ? old.anon : S.anon });
    keys.forEach((k, i) => tx.set(refs[i], { items: newKeys.has(k) ? [...lists[i], { id, s: startMs, e: endMs }] : lists[i] }));
  });
  const wasExtend = S.extendOnly;
  S.busy = false; S.sel = null; S.editingId = null; S.extendOnly = false; S.extendOnly = false;
  toast(night ? `${wasExtend ? "연장" : "수정"}했어요. 밤샘이라 선생님 승인을 다시 기다려요.` : `${wasExtend ? "연장" : "수정"}했어요`);
  render();
}

async function cancelRes(id) {
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "reservations", id);
    const snap = await tx.get(ref);
    if (!snap.exists() || !["confirmed", "pending"].includes(snap.data().status)) throw new Error("이미 취소된 예약이에요.");
    const r = snap.data();
    const refs = lockRefs(r.printer, r.days);
    const locks = await Promise.all(refs.map(x => tx.get(x)));
    tx.update(ref, { status: "cancelled", cancelledAt: serverTimestamp() });
    tx.delete(doc(db, "users", S.user.uid, "myReservations", id));
    refs.forEach((x, i) => { if (locks[i].exists()) tx.set(x, { items: (locks[i].data().items || []).filter(it => it.id !== id) }); });
  });
  toast("예약을 취소했어요");
}

// 1분마다 지금 선/지난 칸 갱신
setInterval(() => { if (S.view === "day" && !document.activeElement?.matches("input")) render(); }, 60000);
