// 3D 프린터 예약웹 — 1~2단계 (예약 + 관리자 기능)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, collection, query, where, onSnapshot,
  runTransaction, serverTimestamp, getDocs, writeBatch, documentId, deleteDoc, addDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = getFirestore(fb);

/* ============ 설정값 ============ */
const SLOT = 10;                 // 10분 단위
const DAY_START = 6 * 60;        // 06:00부터 예약 가능
const DAY_END_VIEW = 24 * 60;    // 달력 사용량 계산 범위
const VIEW_END = 48 * 60;        // 시간표는 다음 날 24:00까지 (밤샘 끝나는 시각 고르기용, 다음 날 부분은 흐리게)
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
  daySet: {},           // 날짜별 휴일/단축일 설정 { "2026-12-23": { type: "short", endMin: 800, note } }
  notes: [],            // 내 예약에 온 관리자 메시지
  myLive: new Map(),    // 내 예약의 실제 상태(관리자가 취소·중지했는지)
  admin: { pending: [], teachers: [], studentAdmins: [] },
  adminInfo: {},        // settings/admins: 선생님 관리자 위치 등
  unsub: {}, adminUnsub: {}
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
// 일과 종료 시각(분): 단축일이면 관리자가 정한 시각, 아니면 목 15:20 / 나머지 16:20
function baseEndMin(dateStr) { return parseYmd(dateStr).getDay() === 4 ? 15 * 60 + 20 : 16 * 60 + 20; }
function dayEndMin(dateStr) { const d = S.daySet[dateStr]; return d && d.type === "short" ? d.endMin : baseEndMin(dateStr); }
function isHoliday(dateStr) { return isWeekend(dateStr) || S.daySet[dateStr]?.type === "holiday"; }
// 밤샘 여부: 시작한 날의 일과 종료 + 4시간을 넘겨서 끝나면 밤샘
function isNight(startMs, endMs) { const ds = ymd(new Date(startMs)); return endMs > msOf(ds, dayEndMin(ds) + NIGHT_MARGIN); }
function displayName(p) { return p.role === "teacher" ? `${p.name} 쌤` : `${p.studentNo} ${p.name}`; }
function isAdmin(p) { return !!(p && (p.creator || p.adminTeacher || p.studentAdmin)); }
function isTeacherAdmin(p) { return !!(p && (p.creator || p.adminTeacher)); }   // 승인·기장 지정·권한 넘기기 가능
function isVip(p) { return !!(p && (p.creator || p.role === "teacher")); }       // 기장이 밀어낼 수 없는 사람
function splitNo(no) { const s = String(no || ""); return s.length === 4 ? `${s[0]}학년 ${s[1]}반 ${Number(s.slice(2))}번` : s; }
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
  x: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  dots: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>',
  ban: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#B42318" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>'
};

/* ============ 로그인 흐름 ============ */
onAuthStateChanged(auth, async (u) => {
  Object.values(S.unsub).forEach(f => f && f()); S.unsub = {};
  Object.values(S.adminUnsub).forEach(f => f && f()); S.adminUnsub = {}; S.adminStarted = false;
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
    watchMine(); render();
  });
  S.unsub.profile = onSnapshot(doc(db, "users", S.user.uid), s => {
    if (!s.exists()) return;
    const wasAdmin = isAdmin(S.profile); S.profile = s.data();
    if (isAdmin(S.profile) !== wasAdmin || !S.adminStarted) startAdminListeners();
    render();
  });
  S.unsub.daySet = onSnapshot(collection(db, "daySettings"), s => {
    S.daySet = Object.fromEntries(s.docs.map(d => [d.id, d.data()])); render();
  });
  S.unsub.adminInfo = onSnapshot(doc(db, "settings", "admins"), s => { S.adminInfo = s.exists() ? s.data() : {}; render(); });
  watchMonth(); watchDay(); startAdminListeners();
}
// 내 예약 id 목록이 바뀔 때마다: 실제 상태 + 관리자 메시지 다시 구독 (in 조건은 30개까지라 다가오는 것 위주)
function watchMine() {
  S.unsub.myLive && S.unsub.myLive(); S.unsub.notes && S.unsub.notes();
  const ids = [...S.myRes.entries()].sort((a, b) => b[1].startMs - a[1].startMs).slice(0, 30).map(([id]) => id);
  if (!ids.length) { S.myLive = new Map(); S.notes = []; return; }
  S.unsub.myLive = onSnapshot(query(collection(db, "reservations"), where(documentId(), "in", ids)), s => {
    S.myLive = new Map(s.docs.map(d => [d.id, { id: d.id, ...d.data() }])); render();
  });
  S.unsub.notes = onSnapshot(query(collection(db, "resNotes"), where("resId", "in", ids)), s => {
    S.notes = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdMs || 0) - (a.createdMs || 0)); render();
  });
}
function startAdminListeners() {
  Object.values(S.adminUnsub).forEach(f => f && f()); S.adminUnsub = {};
  S.adminStarted = true;
  if (!isAdmin(S.profile)) return;
  S.adminUnsub.pending = onSnapshot(query(collection(db, "reservations"), where("status", "==", "pending")), s => {
    S.admin.pending = s.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.endMs > Date.now()).sort((a, b) => a.startMs - b.startMs); render();
  });
  S.adminUnsub.teachers = onSnapshot(query(collection(db, "users"), where("role", "==", "teacher")), s => {
    S.admin.teachers = s.docs.map(d => ({ uid: d.id, ...d.data() })); render();
  });
  S.adminUnsub.sa = onSnapshot(query(collection(db, "users"), where("studentAdmin", "==", true)), s => {
    S.admin.studentAdmins = s.docs.map(d => ({ uid: d.id, ...d.data() })); render();
  });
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
  S.unsub.day = onSnapshot(query(collection(db, "reservations"), where("days", "array-contains-any", [S.date, ymd(addDays(parseYmd(S.date), 1))])), s => {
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
    <p>${S.profile.rejected ? `${esc(S.profile.name)} 쌤 계정 신청이 거절됐어요. 관리자 선생님께 문의해 주세요.` : `${esc(S.profile.name)} 쌤 계정은 관리자 선생님이 승인하면 사용할 수 있어요.`}</p>
    <button class="btn" data-act="logout">로그아웃</button>
  </div></div>`;
}

function navView() {
  const items = [["cal", "달력", I.cal], ["msg", "메시지", I.msg], ["notice", "안내", I.notice]];
  if (isAdmin(S.profile)) items.push(["admin", "관리자", I.admin]);
  const cur = S.view === "day" ? "cal" : S.view;
  return `<nav class="nav" aria-label="메뉴"><div class="logo">${I.logo}</div>
    ${items.map(([k, l, ic]) => { const n = k === "admin" ? adminCount() : 0; return `<button data-act="go" data-v="${k}" aria-label="${l}${n ? `, 처리할 일 ${n}개` : ""}" ${cur === k ? 'aria-current="page"' : ""}>${ic}<span class="lbl">${l}</span>${n ? `<span class="badge">${n}</span>` : ""}</button>`; }).join("")}
    <button class="me" data-act="go" data-v="me" aria-label="내 정보" ${cur === "me" ? 'aria-current="page"' : ""}>${I.me}<span class="lbl">내 정보</span></button>
  </nav>`;
}
function pageView() {
  if (S.view === "cal") return calView();
  if (S.view === "day") return dayView();
  if (S.view === "me") return meView();
  if (S.view === "msg") return notesView();
  if (S.view === "admin" && isAdmin(S.profile)) return adminView();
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
    const closed = other || isHoliday(ds);
    const set = !other ? S.daySet[ds] : null;
    const tag = set?.type === "holiday" ? `<span class="tag">${esc(set.note || "휴일")}</span>` : set?.type === "short" ? `<span class="tag short">단축 ${hm(set.endMin)}</span>` : "";
    const cls = ["day", d.getDay() === 0 ? "sun" : "", d.getDay() === 6 ? "sat" : "", other ? "other" : "", closed ? "closed" : "", ds === today ? "today" : ""].join(" ");
    const u = usage[ds] || { 1: 0, 2: 0 }, full = DAY_END_VIEW - DAY_START;
    const bar = n => `<span class="bar">${n}<b><i style="width:${Math.min(100, Math.round(u[n] / full * 100))}%"></i></b></span>`;
    cells.push(closed
      ? `<div class="${cls}" aria-disabled="true"><span class="n">${d.getDate()}</span>${tag}</div>`
      : `<button class="${cls}" data-act="openDay" data-v="${ds}" aria-label="${dateLabel(ds)} 시간표 보기"><span class="n">${d.getDate()}</span>${tag}<span class="bars">${bar(1)}${bar(2)}</span></button>`);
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

/* ---------- 예약 칸의 ⋮ 메뉴 항목 ---------- */
function menuItems(r, mine, now) {
  const it = [];
  if (mine) {
    if (r.startMs > now) it.push(["edit", "수정"]);
    if (r.endMs > now) it.push(["extend", "연장"], ["cancel", "예약 취소", true]);
  } else {
    if (r.status === "pending" && isTeacherAdmin(S.profile)) it.push(["approve", "밤샘 승인"], ["reject", "밤샘 거절", true]);
    if (isAdmin(S.profile) && r.endMs > now && (!r.vip || isTeacherAdmin(S.profile))) it.push(["push", "밀어내기", true]);
  }
  return it;
}

/* ---------- 시간표 ---------- */
function dayView() {
  const ds = S.date, slotPx = 16, now = Date.now();
  const total = (VIEW_END - DAY_START) / SLOT;
  const nextTop = (1440 - DAY_START) / SLOT * slotPx;
  const nextDs = ymd(addDays(parseYmd(ds), 1));
  const top = ms => ((ms - msOf(ds, DAY_START)) / MIN) / SLOT * slotPx;
  let hours = "";
  for (let h = 6; h <= 48; h++) hours += `<span class="${h >= 24 ? "nx" : ""}" style="top:${(h * 60 - DAY_START) / SLOT * slotPx}px">${pad(h % 24)}:00</span>`;

  const col = (p) => {
    const on = S.printers["p" + p];
    let slots = "";
    for (let i = 0; i < total; i++) {
      const min = DAY_START + i * SLOT, past = msOf(ds, min) + SLOT * MIN <= now;
      slots += `<button class="slot${past ? " past" : ""}${min >= 1440 ? " nx" : ""}" style="top:${i * slotPx}px" data-act="slot" data-p="${p}" data-m="${min}" ${past || !on ? "disabled" : ""} aria-label="프린터${p} ${min >= 1440 ? "다음 날 " : ""}${hm(min)}"></button>`;
    }
    let menuHtml = "";
    const blocks = S.dayRes.filter(r => r.printer === p).map(r => {
      const vs = Math.max(r.startMs, msOf(ds, DAY_START)), ve = Math.min(r.endMs, msOf(ds, VIEW_END));
      if (ve <= vs) return "";
      const mine = S.myRes.has(r.id);
      const editing = S.editingId === r.id;   // 수정·연장 중인 내 예약은 흐리게 + 눌러도 통과해서 아래 칸이 눌리게
      const cls = ["blk", mine ? "mine" : "", r.status === "pending" ? "pending" : "", editing ? "editing" : ""].join(" ");
      const items = menuItems(r, mine, now);
      if (S.menuOpen === r.id) menuHtml = `<div class="menu" role="menu" style="top:${top(vs) + 30}px">${items.map(([a, l, danger]) => `<button role="menuitem" data-act="${a}" data-v="${r.id}"${danger ? ' class="danger"' : ""}>${l}</button>`).join("")}</div>`;
      const label = mine && r.anon ? `${esc(r.display)} (나)` : mine ? `${esc(r.display)} (나)` : esc(r.display);
      return `<div class="${cls}" style="top:${top(vs)}px;height:${Math.max(slotPx, top(ve) - top(vs))}px">
        <strong>${label}</strong><span class="t">${fmtRange(r)}</span>
        ${r.status === "pending" ? `<span class="chip amber">밤샘 · 승인 대기</span>` : ""}
        ${items.length && !editing ? `<button class="kebab" data-act="menu" data-v="${r.id}" aria-label="예약 메뉴" aria-haspopup="menu" aria-expanded="${S.menuOpen === r.id}">${I.dots}</button>` : ""}
      </div>`;
    }).join("");
    let sel = "";
    if (S.sel && S.sel.printer === p) {
      const sTop = (S.sel.start - DAY_START) / SLOT * slotPx, sH = (Math.min(S.sel.end, VIEW_END) - S.sel.start) / SLOT * slotPx;
      sel = `<div class="sel${sH < 40 ? " small" : ""}" style="top:${sTop}px;height:${sH}px"><span>${S.selWaitingEnd ? `${hm(S.sel.start)}부터 · 끝 칸을 누르세요` : `${hm(S.sel.start)} – ${S.sel.end > 1440 ? "다음 날 " : ""}${hm(S.sel.end)}`}</span></div>`;
    }
    return `<div class="tt-col${on ? "" : " off"}" style="height:${total * slotPx}px"><div class="nextday" style="top:${nextTop}px"></div>${slots}${blocks}${sel}${menuHtml}</div>`;
  };

  const endMin = dayEndMin(ds);
  const line = (min, cls, txt) => min >= DAY_START && min <= VIEW_END ? `<div class="hline ${cls}" style="top:${(min - DAY_START) / SLOT * slotPx}px"><span>${txt}</span></div>` : "";
  const nowD = new Date(), nowLine = ds === ymd(nowD) ? line(nowD.getHours() * 60 + nowD.getMinutes(), "now", "지금") : "";

  const ph = p => { const on = S.printers["p" + p]; return `<div class="ph">프린터${p}<span class="dot ${on ? "on" : "off"}" role="img" aria-label="${on ? "사용 가능" : "사용 불가"}"></span>
    ${isAdmin(S.profile) ? `<button class="switch green" role="switch" aria-checked="${on}" aria-label="프린터${p} 사용 가능 (관리자)" data-act="printerToggle" data-v="${p}" style="margin-left:auto;margin-right:12px"></button>` : ""}</div>`; };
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
          <div class="nextline" style="top:${nextTop}px"><span>다음 날 · ${dateLabel(nextDs)}</span></div>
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
  if (isHoliday(ds)) return { ok: false, msg: `${S.daySet[ds]?.note || "휴일"}이라 예약할 수 없어요.`, kind: "err" };
  if (start < DAY_START) return { ok: false, msg: "06:00부터 예약할 수 있어요.", kind: "err" };
  if (start >= 1440) return { ok: false, msg: "시작은 이 날짜 안에서 골라주세요. 다음 날 칸은 끝나는 시각으로만 쓸 수 있어요.", kind: "err" };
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
    <div class="between"><div><h2>${S.extendOnly ? "예약 연장" : S.editingId ? "예약 수정" : "예약하기"}</h2><p class="sub">${dateLabel(S.date)}</p></div>${S.editingId ? `<button class="iconbtn" data-act="editCancel" aria-label="${S.extendOnly ? "연장" : "수정"} 그만하기">${I.x}</button>` : ""}</div>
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
    <button class="btn primary block grow" data-act="reserve" ${chk.ok && !S.busy ? "" : "disabled"}>${S.busy ? "저장 중…" : sel ? S.extendOnly ? `${sel.end > 1440 ? "다음 날 " : ""}${hm(sel.end)}까지 연장` : `${hm(sel.start)} – ${sel.end > 1440 ? "다음 날 " : ""}${hm(sel.end)} ${S.editingId ? "으로 수정" : "예약하기"}` : "예약하기"}</button>
  </aside>`;
}
function firstOnPrinter() { return S.printers.p1 ? 1 : S.printers.p2 ? 2 : 1; }

/* ---------- 메시지 (2단계: 관리자 알림만, 3단계에서 대화로 확장) ---------- */
function notesView() {
  const items = S.notes.map(n => {
    const r = S.myLive.get(n.resId) || S.myRes.get(n.resId);
    const when = n.createdMs ? new Date(n.createdMs) : null;
    return `<div class="it"><span class="grow"><strong>관리자</strong> · ${esc(n.text)}
      ${r ? `<br><span style="color:var(--muted);font-size:12px">프린터${r.printer} · ${dateLabel(ymd(new Date(r.startMs)))} ${fmtRange(r)}</span>` : ""}</span>
      ${when ? `<span style="color:var(--muted);font-size:12px;flex:none">${when.getMonth() + 1}/${when.getDate()} ${hm(when.getHours() * 60 + when.getMinutes())}</span>` : ""}</div>`;
  }).join("");
  return `<div class="head"><h1>메시지</h1></div><div class="me-page"><section class="card" style="max-width:720px">
    <h1 style="font-size:18px">관리자 알림</h1><p>내 예약이 승인·취소·중지·복구되면 여기에 와요. 1:1 대화는 3단계에서 생겨요.</p>
    <div class="list">${items || `<p class="empty">아직 받은 알림이 없어요.</p>`}</div></section></div>`;
}

/* ---------- 관리자 ---------- */
function adminCount() {
  const p = S.profile; if (!isAdmin(p)) return 0;
  return S.admin.pending.length + (isTeacherAdmin(p) ? S.admin.teachers.filter(t => !t.approved && !t.rejected).length : 0);
}
function adminView() {
  const p = S.profile, T = isTeacherAdmin(p);
  const pend = S.admin.pending.map(r => `<div class="it amber"><span class="grow"><strong>${esc(r.display)}</strong> · 프린터${r.printer}<br>
      <span style="font-size:13px">${dateLabel(ymd(new Date(r.startMs)))} ${fmtRange(r)}</span></span>
      ${T ? `<button class="btn" data-act="reject" data-v="${r.id}">거절</button><button class="btn primary" data-act="approve" data-v="${r.id}">승인</button>` : `<span class="hint">선생님 승인 대기</span>`}</div>`).join("");
  const waitT = S.admin.teachers.filter(t => !t.approved && !t.rejected).map(t => `<div class="it"><span class="grow"><strong>${esc(t.name)} 쌤</strong> 가입 신청</span>
      <button class="btn" data-act="teacherReject" data-v="${t.uid}">거절</button><button class="btn primary" data-act="teacherApprove" data-v="${t.uid}">승인</button></div>`).join("");
  const today = ymd(new Date());
  const days = Object.entries(S.daySet).filter(([d]) => d >= today).sort().map(([d, v]) => `<div class="it"><span class="grow"><strong>${dateLabel(d)}</strong>
      ${v.type === "holiday" ? `<span class="tag">휴일</span>` : `<span class="tag short">단축 · 일과 종료 ${hm(v.endMin)}</span>`} ${esc(v.note || "")}</span>
      <button class="btn" style="height:36px" data-act="dayDel" data-v="${d}">삭제</button></div>`).join("");
  const adminT = S.admin.teachers.filter(t => t.adminTeacher);
  const others = S.admin.teachers.filter(t => t.approved && !t.adminTeacher);
  const sa = S.admin.studentAdmins;
  return `<div class="head"><h1>관리자</h1><span class="chip" style="background:var(--accent-soft);color:var(--accent-ink)">${p.creator ? "제작자" : p.adminTeacher ? "선생님 관리자" : "학생 관리자"}로 보는 중</span></div>
  <div class="me-page admin-grid">
    <section class="card"><h1 style="font-size:17px">밤샘 승인 대기 ${S.admin.pending.length ? `<span class="badge static">${S.admin.pending.length}</span>` : ""}</h1>
      <div class="list">${pend || `<p class="empty">승인할 예약이 없어요.</p>`}</div></section>

    ${T ? `<section class="card"><h1 style="font-size:17px">선생님 가입 승인</h1><div class="list">${waitT || `<p class="empty">신청이 없어요.</p>`}</div></section>` : ""}

    <section class="card"><h1 style="font-size:17px">휴일 · 단축일</h1>
      <form class="list" data-form="day">
        <div class="row2"><label class="field">날짜<input type="date" name="date" required min="${today}"></label>
          <label class="field">종류<select name="type"><option value="short">단축 (일과 종료 변경)</option><option value="holiday">휴일 (예약 막기)</option></select></label></div>
        <div class="row2"><label class="field">단축일 일과 종료<input type="time" name="end" step="600" value="12:20"></label>
          <label class="field">메모<input name="note" maxlength="20" placeholder="예: 기말고사"></label></div>
        <button class="btn primary" type="submit">추가</button>
        <p class="hint" style="margin:0">휴일로 지정하면 그날 시작하는 예약은 취소되고, 단축일로 바뀌어 밤샘이 된 예약은 승인 대기로 바뀌어요. 주말은 자동으로 막혀요.</p>
      </form>
      <div class="list">${days}</div></section>

    <section class="card"><h1 style="font-size:17px">관리자 정보</h1>
      <p>안내 화면에서 모든 사용자에게 보여요.</p>
      <div class="it" style="flex-wrap:wrap"><span class="grow"><span class="hint">선생님 관리자</span><br><strong>${adminT.map(t => esc(t.name) + " 쌤").join(", ") || "아직 없음"}</strong> · ${esc(S.adminInfo.teacherPlace || "위치 미입력")}</span></div>
      ${T ? `<form class="row2" data-form="place"><label class="field">선생님 위치<input name="place" maxlength="30" value="${esc(S.adminInfo.teacherPlace || "")}" placeholder="2층 1교무실"></label><button class="btn" type="submit" style="align-self:end">저장</button></form>
      <form class="row2" data-form="transfer"><label class="field">관리자 권한 넘겨주기 (선생님에게만)<select name="uid" required><option value="">선생님 선택</option>${others.map(t => `<option value="${t.uid}">${esc(t.name)} 쌤</option>`).join("")}</select></label>
        <button class="btn" type="submit" style="align-self:end">넘겨주기</button></form>` : ""}
      <div class="it"><span class="grow"><span class="hint">학생 관리자 (기장)</span><br><strong>${sa.map(u => `${esc(u.name)} · ${splitNo(u.studentNo)}`).join(", ") || "아직 없음"}</strong></span>
        ${T && sa.length ? `<button class="btn" style="height:36px" data-act="saClear">해제</button>` : ""}</div>
      ${T ? `<form class="row2" data-form="sa"><label class="field">기장 지정 (학번 4자리)<input name="no" inputmode="numeric" pattern="[1-3][0-9][0-9]{2}" maxlength="4" required placeholder="2315"></label>
        <button class="btn" type="submit" style="align-self:end">지정</button></form>` : ""}
    </section>
  </div>`;
}

/* ---------- 내 정보 ---------- */
function meView() {
  const p = S.profile, st = p.role === "student";
  const STATUS = { confirmed: "", pending: " · 승인 대기", cancelled: " · 취소됨", rejected: " · 거절됨", pushed: " · 밀려남", suspended: " · 프린터 중지로 보류" };
  const mine = [...S.myRes.entries()].map(([id, r]) => ({ id, ...r, ...(S.myLive.get(id) || {}) }))
    .filter(r => r.endMs > Date.now()).sort((a, b) => a.startMs - b.startMs);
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
      <div class="list">${mine.length ? mine.map(r => `<div class="it"><span class="grow"><strong>프린터${r.printer}</strong> · ${dateLabel(ymd(new Date(r.startMs)))} ${fmtRange(r)}${r.anon ? " · 익명" : ""}${STATUS[r.status] || ""}</span>
        <button class="btn" style="height:36px" data-act="openDay" data-v="${ymd(new Date(r.startMs))}">보기</button></div>`).join("") : `<p class="empty">예약이 없어요.</p>`}</div>
    </section>
    <button class="btn" data-act="logout" style="max-width:520px">로그아웃</button>
  </div>`;
}

/* ============ 동작 ============ */
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (S.menuOpen && (!el || el.dataset.act !== "menu")) { S.menuOpen = null; if (!el) { render(); return; } }
  if (!el) return;
  const act = el.dataset.act, v = el.dataset.v;
  if (act === "menu") { S.menuOpen = S.menuOpen === v ? null : v; render(); return; }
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
    else if (act === "approve") { await approveRes(v); }
    else if (act === "reject") { const why = prompt("거절 사유 (예약자에게 전달돼요)"); if (why !== null) await adminRemove(v, "rejected", `밤샘 출력이 거절됐어요.${why.trim() ? " 사유: " + why.trim() : ""}`); }
    else if (act === "push") {
      const why = prompt("밀어내는 사유를 꼭 적어주세요 (예약자에게 전달돼요)");
      if (why === null) return; if (!why.trim()) { toast("사유를 적어야 밀어낼 수 있어요"); return; }
      await adminRemove(v, "pushed", `관리자가 예약을 밀어냈어요. 사유: ${why.trim()}`, { reason: why.trim() });
    }
    else if (act === "printerToggle") await printerToggle(Number(v));
    else if (act === "teacherApprove") { await updateDoc(doc(db, "users", v), { approved: true }); toast("승인했어요"); }
    else if (act === "teacherReject") { if (confirm("이 선생님 신청을 거절할까요?")) await updateDoc(doc(db, "users", v), { rejected: true }); }
    else if (act === "dayDel") { if (confirm(`${dateLabel(v)} 설정을 지울까요? (이미 취소된 예약은 돌아오지 않아요)`)) await deleteDoc(doc(db, "daySettings", v)); }
    else if (act === "saClear") { const b = writeBatch(db); S.admin.studentAdmins.forEach(u => b.update(doc(db, "users", u.uid), { studentAdmin: false })); await b.commit(); toast("기장 지정을 해제했어요"); }
  } catch (err) { console.error(err); toast(err.message || "문제가 생겼어요. 다시 시도해 주세요."); S.busy = false; render(); }
});

function onSlot(p, min) {
  if (S.extendOnly && S.sel) { if (p === S.sel.printer && min + SLOT > S.sel.start) { S.sel.end = min + SLOT; render(); } return; }
  if (!S.sel || S.sel.printer !== p || !S.selWaitingEnd) {
    if (min >= 1440) { toast("다음 날 칸은 끝나는 시각으로만 골라요. 먼저 오늘 칸에서 시작을 누르세요."); return; }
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
    } else if (f.dataset.form === "day") {
      await saveDaySetting(data.date, data.type, data.type === "short" ? toMin(data.end) : null, (data.note || "").trim());
      f.reset();
    } else if (f.dataset.form === "place") {
      await setDoc(doc(db, "settings", "admins"), { teacherPlace: data.place.trim() }, { merge: true }); toast("저장했어요");
    } else if (f.dataset.form === "transfer") {
      const t = S.admin.teachers.find(x => x.uid === data.uid); if (!t) return;
      if (!confirm(`${t.name} 쌤에게 선생님 관리자 권한을 넘길까요? 지금 관리자 선생님은 일반 선생님이 돼요.`)) return;
      const b = writeBatch(db);
      S.admin.teachers.filter(x => x.adminTeacher).forEach(x => b.update(doc(db, "users", x.uid), { adminTeacher: false }));
      b.update(doc(db, "users", t.uid), { adminTeacher: true, approved: true });
      await b.commit(); toast("권한을 넘겼어요");
    } else if (f.dataset.form === "sa") {
      const found = await getDocs(query(collection(db, "users"), where("studentNo", "==", data.no.trim())));
      const st = found.docs.filter(d => d.data().role === "student");
      if (!st.length) { toast("그 학번으로 가입한 학생이 없어요"); return; }
      if (st.length > 1) { toast("같은 학번이 여러 명이에요. 학번을 먼저 정리해 주세요"); return; }
      const u = st[0].data();
      if (!confirm(`${u.name} (${splitNo(u.studentNo)})을 기장으로 지정할까요? 기존 기장은 해제돼요.`)) return;
      const b = writeBatch(db);
      S.admin.studentAdmins.forEach(x => b.update(doc(db, "users", x.uid), { studentAdmin: false }));
      b.update(doc(db, "users", st[0].id), { studentAdmin: true });
      await b.commit(); toast("기장을 지정했어요"); f.reset();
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
      status: chk.night ? "pending" : "confirmed", vip: isVip(S.profile), createdAt: serverTimestamp()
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

/* ============ 2단계: 관리자 동작 ============ */
function noteRef() { return doc(collection(db, "resNotes")); }
function noteData(resId, text) { return { resId, text, createdMs: Date.now(), createdAt: serverTimestamp() }; }
function lockKey(printer, day) { return `p${printer}_${day}`; }

// 밤샘 승인
async function approveRes(id) {
  const b = writeBatch(db);
  b.update(doc(db, "reservations", id), { status: "confirmed", approvedAt: serverTimestamp() });
  b.set(noteRef(), noteData(id, "밤샘 출력이 승인됐어요."));
  await b.commit(); toast("승인했어요");
}

// 관리자가 예약을 없앨 때 (거절, 밀어내기, 휴일 지정): 잠금에서 빼고 상태 바꾸고 알림
async function adminRemove(id, status, text, extra = {}) {
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "reservations", id);
    const snap = await tx.get(ref);
    if (!snap.exists() || !["confirmed", "pending"].includes(snap.data().status)) throw new Error("이미 처리된 예약이에요.");
    const r = snap.data();
    const refs = r.days.map(d => doc(db, "locks", lockKey(r.printer, d)));
    const locks = await Promise.all(refs.map(x => tx.get(x)));
    tx.update(ref, { status, cancelledAt: serverTimestamp(), ...extra });
    refs.forEach((x, i) => { if (locks[i].exists()) tx.set(x, { items: (locks[i].data().items || []).filter(it => it.id !== id) }); });
    tx.set(noteRef(), noteData(id, text));
  });
  toast("처리했어요");
}

// 프린터 켜고 끄기
async function printerToggle(p) {
  const on = S.printers["p" + p];
  if (on) {
    const why = prompt(`프린터${p}를 사용 불가로 바꿔요.\n앞으로 잡힌 예약은 모두 취소되고 예약자에게 메시지가 가요.\n다시 켜면 아직 시작 안 한 예약과 30분 넘게 남은 진행 중 예약은 복구돼요.\n\n예약자에게 보낼 사유:`);
    if (why === null) return;
    await printerOff(p, why.trim());
  } else {
    await printerOn(p);
  }
}
async function printerOff(p, why) {
  const now = Date.now();
  const all = await getDocs(query(collection(db, "reservations"), where("printer", "==", p)));
  const targets = all.docs.filter(d => ["confirmed", "pending"].includes(d.data().status) && d.data().endMs > now).map(d => d.id);
  await runTransaction(db, async (tx) => {
    const snaps = await Promise.all(targets.map(id => tx.get(doc(db, "reservations", id))));
    const live = snaps.filter(sn => sn.exists() && ["confirmed", "pending"].includes(sn.data().status));
    const keys = [...new Set(live.flatMap(sn => sn.data().days.map(d => lockKey(p, d))))];
    const locks = await Promise.all(keys.map(k => tx.get(doc(db, "locks", k))));
    const ids = new Set(live.map(sn => sn.id));
    live.forEach(sn => {
      tx.update(sn.ref, { status: "suspended", prevStatus: sn.data().status, suspendedAt: serverTimestamp() });
      tx.set(noteRef(), noteData(sn.id, `프린터${p}가 사용 불가로 바뀌어 예약이 취소됐어요.${why ? " 사유: " + why : ""} 다시 사용 가능해지면 자동으로 복구돼요.`));
    });
    keys.forEach((k, i) => { if (locks[i].exists()) tx.set(doc(db, "locks", k), { items: (locks[i].data().items || []).filter(it => !ids.has(it.id)) }); });
    tx.set(doc(db, "settings", "printers"), { ["p" + p]: false }, { merge: true });
  });
  toast(`프린터${p}를 껐어요 (예약 ${targets.length}건 중지)`);
}
async function printerOn(p) {
  const T = Date.now();
  const all = await getDocs(query(collection(db, "reservations"), where("printer", "==", p)));
  const targets = all.docs.filter(d => d.data().status === "suspended").map(d => d.id);
  let restored = 0;
  await runTransaction(db, async (tx) => {
    restored = 0;
    const snaps = (await Promise.all(targets.map(id => tx.get(doc(db, "reservations", id))))).filter(sn => sn.exists() && sn.data().status === "suspended");
    const keys = [...new Set(snaps.flatMap(sn => sn.data().days.map(d => lockKey(p, d))))];
    const lockSnaps = await Promise.all(keys.map(k => tx.get(doc(db, "locks", k))));
    const lists = Object.fromEntries(keys.map((k, i) => [k, lockSnaps[i].exists() ? lockSnaps[i].data().items || [] : []]));
    snaps.sort((a, b) => a.data().startMs - b.data().startMs).forEach(sn => {
      const r = sn.data();
      // 복구 규칙: 아직 시작 안 했으면 복구 / 진행 중이면 30분 넘게 남았을 때만 / 끝났으면 복구 안 함
      const ok = r.startMs >= T || (r.startMs < T && r.endMs - T > 30 * MIN);
      const myKeys = r.days.map(d => lockKey(p, d));
      const clash = myKeys.some(k => lists[k].some(it => it.s < r.endMs && it.e > r.startMs));
      if (ok && !clash) {
        myKeys.forEach(k => lists[k].push({ id: sn.id, s: r.startMs, e: r.endMs }));
        tx.update(sn.ref, { status: r.prevStatus || "confirmed", restoredAt: serverTimestamp() });
        tx.set(noteRef(), noteData(sn.id, `프린터${p}가 다시 사용 가능해져서 예약이 복구됐어요.`));
        restored++;
      } else {
        tx.update(sn.ref, { status: "cancelled", cancelledAt: serverTimestamp() });
        tx.set(noteRef(), noteData(sn.id, `프린터${p}가 다시 켜졌지만, 남은 시간이 30분 이하라 예약은 복구되지 않았어요.`));
      }
    });
    keys.forEach(k => tx.set(doc(db, "locks", k), { items: lists[k] }));
    tx.set(doc(db, "settings", "printers"), { ["p" + p]: true }, { merge: true });
  });
  toast(`프린터${p}를 켰어요 (예약 ${restored}건 복구)`);
}

// 휴일·단축일 저장 + 기존 예약 정리
async function saveDaySetting(date, type, endMin, note) {
  if (!date) return;
  await setDoc(doc(db, "daySettings", date), type === "holiday" ? { type, note } : { type, endMin, note });
  const found = await getDocs(query(collection(db, "reservations"), where("days", "array-contains", date)));
  const startsThatDay = found.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(r => ["confirmed", "pending"].includes(r.status) && ymd(new Date(r.startMs)) === date);
  let n = 0;
  if (type === "holiday") {
    for (const r of startsThatDay) { await adminRemove(r.id, "cancelled", `${dateLabel(date)}이 휴일(${note || "휴일"})로 지정되어 예약이 취소됐어요.`); n++; }
    toast(`휴일로 지정했어요${n ? ` (예약 ${n}건 취소)` : ""}`);
  } else {
    const limit = msOf(date, endMin + NIGHT_MARGIN);
    const b = writeBatch(db);
    startsThatDay.filter(r => r.status === "confirmed" && r.endMs > limit).forEach(r => {
      b.update(doc(db, "reservations", r.id), { status: "pending" });
      b.set(noteRef(), noteData(r.id, `${dateLabel(date)}이 단축일(일과 종료 ${hm(endMin)})로 바뀌어 예약이 밤샘 출력이 됐어요. 선생님 승인을 기다려요.`));
      n++;
    });
    if (n) await b.commit();
    toast(`단축일로 지정했어요${n ? ` (예약 ${n}건 승인 대기로 변경)` : ""}`);
  }
}

// 1분마다 지금 선/지난 칸 갱신
setInterval(() => { if (S.view === "day" && !document.activeElement?.matches("input")) render(); }, 60000);
