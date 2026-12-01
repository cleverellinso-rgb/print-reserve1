// 3D 프린터 예약웹 — 1~4단계 (예약 + 관리자 + 대기·메시지 + 안내·나이스 휴일)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, collection, query, where, onSnapshot,
  runTransaction, serverTimestamp, getDocs, writeBatch, documentId, deleteDoc, addDoc, orderBy, limit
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
  adminInfo: {},        // settings/admins: 선생님 관리자 이름·위치, 기장 이름·학번
  myWaits: new Map(), waitLive: new Map(), dayWaits: [],
  myRooms: new Map(), rooms: new Map(), adminRooms: [], openRoom: null, roomMsgs: [], waitPop: null, inquiry: null,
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
// 학년도: 3월~다음 해 2월 (2027년 1월이면 2026학년도)
function schoolYear(d = new Date()) { return d.getMonth() >= 2 ? d.getFullYear() : d.getFullYear() - 1; }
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
  gear: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  x: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  dots: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>',
  ban: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#B42318" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>'
};

/* ============ 로그인 흐름 ============ */
onAuthStateChanged(auth, async (u) => {
  Object.values(S.unsub).forEach(f => f && f()); S.unsub = {};
  Object.values(S.adminUnsub).forEach(f => f && f()); S.adminUnsub = {}; S.adminStarted = false;
  Object.values(S.roomUnsub || {}).forEach(f => f && f()); S.roomUnsub = {}; S.rooms = new Map(); S.unsub.msgs && S.unsub.msgs();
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
  S.unsub.notices = onSnapshot(query(collection(db, "notices"), orderBy("createdMs", "desc"), limit(50)), s => {
    S.notices = s.docs.map(d => ({ id: d.id, ...d.data() })); render();
  });
  S.unsub.rules = onSnapshot(doc(db, "settings", "rules"), s => { S.rules = s.exists() ? s.data().items || [] : []; render(); });
  S.unsub.myWaits = onSnapshot(collection(db, "users", S.user.uid, "myWaits"), s => {
    S.myWaits = new Map(s.docs.map(d => [d.id, d.data()])); watchMine(); render();
  });
  S.unsub.myRooms = onSnapshot(collection(db, "users", S.user.uid, "myRooms"), s => {
    S.myRooms = new Map(s.docs.map(d => [d.id, d.data()])); syncRooms(); render();
  });
  watchMonth(); watchDay(); startAdminListeners();
}
// 내 예약 id 목록이 바뀔 때마다: 실제 상태 + 관리자 메시지 다시 구독 (in 조건은 30개까지라 다가오는 것 위주)
function watchMine() {
  ["myLive", "notes", "waitLive", "pushedWaits"].forEach(k => { S.unsub[k] && S.unsub[k](); S.unsub[k] = null; });
  const resIds = [...S.myRes.entries()].sort((a, b) => b[1].startMs - a[1].startMs).slice(0, 20).map(([id]) => id);
  const waitIds = [...S.myWaits.entries()].sort((a, b) => b[1].startMs - a[1].startMs).slice(0, 10).map(([id]) => id);
  const ids = [...resIds, ...waitIds];
  if (resIds.length) {
    S.unsub.myLive = onSnapshot(query(collection(db, "reservations"), where(documentId(), "in", resIds)), s => {
      S.myLive = new Map(s.docs.map(d => [d.id, { id: d.id, ...d.data() }])); render();
    });
    // 관리자가 밀어내서 자동으로 생긴 내 대기 (내 예약 id로 연결됨)
    S.unsub.pushedWaits = onSnapshot(query(collection(db, "waits"), where("ownerRes", "in", resIds)), s => {
      S.pushedWaits = s.docs.map(d => ({ id: d.id, ...d.data() })); mergeWaits(); render();
    });
  } else { S.myLive = new Map(); S.pushedWaits = []; }
  if (waitIds.length) {
    S.unsub.waitLive = onSnapshot(query(collection(db, "waits"), where(documentId(), "in", waitIds)), s => {
      S.ownWaits = s.docs.map(d => ({ id: d.id, ...d.data() })); mergeWaits(); render();
    });
  } else S.ownWaits = [];
  if (ids.length) {
    S.unsub.notes = onSnapshot(query(collection(db, "resNotes"), where("resId", "in", ids)), s => {
      S.notes = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdMs || 0) - (a.createdMs || 0));
      syncRooms(); render();
    });
  } else S.notes = [];
  mergeWaits();
}
function mergeWaits() {
  S.waitLive = new Map([...(S.ownWaits || []), ...(S.pushedWaits || [])].map(w => [w.id, w]));
  expireOffers([...S.waitLive.values()]);
}
// 내가 들어가 있는 대화방 구독: 내가 시작한 방(myRooms) + 내 예약·대기로 온 방(알림의 roomId) + 관리자 문의방
function syncRooms() {
  S.roomUnsub = S.roomUnsub || {};
  const want = new Set([...S.myRooms.keys(), ...S.notes.filter(n => n.roomId).map(n => n.roomId)]);
  Object.keys(S.roomUnsub).forEach(id => { if (!want.has(id)) { S.roomUnsub[id](); delete S.roomUnsub[id]; S.rooms.delete(id); } });
  want.forEach(id => {
    if (S.roomUnsub[id]) return;
    S.roomUnsub[id] = onSnapshot(doc(db, "rooms", id), sn => { if (sn.exists()) { S.rooms.set(id, { id, ...sn.data() }); render(); } }, () => {});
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
  const myKey = S.profile.adminTeacher ? "teacher" : S.profile.studentAdmin ? "sa" : null;   // 제작자는 문의 목록에 없음
  if (myKey) S.adminUnsub.rooms = onSnapshot(query(collection(db, "rooms"), where("kind", "==", "admin"), where("to", "array-contains", myKey)), s => {
    S.adminRooms = s.docs.map(d => ({ id: d.id, ...d.data() })); render();
  });
  S.adminUnsub.users = onSnapshot(collection(db, "users"), s => {
    S.allUsers = s.docs.map(d => ({ uid: d.id, ...d.data() })); cleanupGraduates(S.allUsers); render();
  }, () => {});
  S.adminUnsub.school = onSnapshot(doc(db, "settings", "school"), s => {
    S.school = s.exists() ? s.data() : {};
    // 관리자가 들어오면 일주일에 한 번 나이스 휴일 자동 불러오기
    if (S.school.neisKey && Date.now() - (S.school.syncedMs || 0) > 7 * 86400000 && !S.neisRunning) syncNeis(true);
    render();
  }, () => {});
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
  S.unsub.day && S.unsub.day(); S.unsub.dayWaits && S.unsub.dayWaits();
  S.unsub.dayWaits = onSnapshot(query(collection(db, "waits"), where("days", "array-contains-any", [S.date, ymd(addDays(parseYmd(S.date), 1))])), s => {
    S.dayWaits = s.docs.map(d => ({ id: d.id, ...d.data() })).filter(w => w.status === "waiting" || w.status === "offered");
    expireOffers(S.dayWaits);
    if (S.view === "day") render();
  });
  S.unsub.day = onSnapshot(query(collection(db, "reservations"), where("days", "array-contains-any", [S.date, ymd(addDays(parseYmd(S.date), 1))])), s => {
    const all = s.docs.map(d => ({ id: d.id, ...d.data() }));
    S.dayRes = all.filter(r => r.status === "confirmed" || r.status === "pending");
    S.daySusp = all.filter(r => r.status === "suspended");   // 프린터 중지로 보류된 예약: 빗금 쳐서 보여주기만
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
  // 다시 그려도 스크롤 위치 유지 (선택지를 누를 때마다 위로 튀지 않게)
  const KEEP = [".settings", ".admin-page .scroll", ".day-form", ".day-list", ".notice-page .scroll", ".me-body", ".me-day", ".rooms", ".msg-page .chat-body", ".me-page", ".panel"];
  const kept = KEEP.map(sel => [...document.querySelectorAll(sel)].map(el => el.scrollTop));
  app.innerHTML = `<div class="shell">${navView()}<div class="page">${pageView()}</div></div>`;
  KEEP.forEach((sel, i) => document.querySelectorAll(sel).forEach((el, j) => { if (kept[i][j]) el.scrollTop = kept[i][j]; }));
  const sc = document.querySelector(".tt-scroll");
  if (sc && S.focusMs != null) {
    // "예약 보러 가기": 그 예약 시작 시각이 화면 위쪽에 오게
    const min = (S.focusMs - msOf(S.date, 0)) / MIN;
    sc.scrollTop = Math.max(0, (min - DAY_START) / SLOT * 16 - 48);
    S.focusMs = null;
    setTimeout(() => { S.focusId = null; document.querySelectorAll(".blk.focus").forEach(b => b.classList.remove("focus")); }, 2500);
  } else if (sc) sc.scrollTop = keepScroll ?? defaultScroll();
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

const DEFAULT_RULES = [
  "출력이 끝나면 바로 회수해요.",
  "못 가면 다음 예약자에게 부탁 메시지를 보내요.",
  "일과 종료 4시간 뒤(월·화·수·금 20:20, 목 19:20)를 넘기면 선생님 승인이 필요해요.",
  "못 쓰게 되면 바로 취소해요."
];
// 주의사항: 관리자가 안내 화면에서 고친 내용(settings/rules)이 있으면 그걸 씀
function rulesList() { return S.rules?.length ? S.rules : DEFAULT_RULES; }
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
    <div class="rules"><strong>주의사항</strong><ol>${rulesList().map(r => `<li>${esc(r)}</li>`).join("")}</ol></div>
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
    ${items.map(([k, l, ic]) => { const n = k === "admin" ? adminCount() : k === "msg" ? unreadCount() : 0; const dot = k === "notice" && newNotice(); return `<button data-act="go" data-v="${k}" aria-label="${l}${n ? `, 새 소식 ${n}개` : dot ? ", 새 공지" : ""}" ${cur === k ? 'aria-current="page"' : ""}>${ic}<span class="lbl">${l}</span>${n ? `<span class="badge">${n}</span>` : dot ? `<span class="badge dot"></span>` : ""}</button>`; }).join("")}
    <button class="me" data-act="go" data-v="me" aria-label="내 정보" ${cur === "me" ? 'aria-current="page"' : ""}>${I.me}<span class="lbl">내 정보</span></button>
  </nav>`;
}
function pageView() {
  if (S.view === "cal") return calView();
  if (S.view === "day") return dayView();
  if (S.view === "me") return meView();
  if (S.view === "msg") return notesView();
  if (S.view === "notice") return noticeView();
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
    if (r.endMs > now) it.push(["extend", "연장"]);
    if (r.startMs <= now && !r.collectedMs) it.push(["collect", "회수 완료"]);
    if (r.endMs > now && nextReservation(r)) it.push(["favor", "다음 예약자에게 회수 부탁"]);
    if (r.endMs > now) it.push(["cancel", "예약 취소", true]);
  } else {
    it.push(["dm", "메시지 보내기"]);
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
    const susp = (S.daySusp || []).filter(r => r.printer === p).map(r => {
      const vs = Math.max(r.startMs, msOf(ds, DAY_START)), ve = Math.min(r.endMs, msOf(ds, VIEW_END));
      if (ve <= vs) return "";
      const mine = S.myRes.has(r.id);
      return `<div class="blk suspended${mine ? " mine" : ""}${S.focusId === r.id ? " focus" : ""}" style="top:${top(vs)}px;height:${Math.max(slotPx, top(ve) - top(vs))}px">
        <strong>${esc(r.display)}${mine ? " (나)" : ""}</strong><span class="t">${fmtRange(r)}</span><span class="chip" style="background:#FEF3F2;color:#B42318">프린터 중지로 보류</span></div>`;
    }).join("");
    const blocks = susp + S.dayRes.filter(r => r.printer === p).map(r => {
      const vs = Math.max(r.startMs, msOf(ds, DAY_START)), ve = Math.min(r.endMs, msOf(ds, VIEW_END));
      if (ve <= vs) return "";
      const mine = S.myRes.has(r.id);
      const editing = S.editingId === r.id;   // 수정·연장 중인 내 예약은 흐리게 + 눌러도 통과해서 아래 칸이 눌리게
      const cls = ["blk", mine ? "mine" : "", r.status === "pending" ? "pending" : "", editing ? "editing" : "", S.focusId === r.id ? "focus" : ""].join(" ");
      const items = menuItems(r, mine, now);
      if (S.menuOpen === r.id) menuHtml = `<div class="menu" role="menu" style="top:${top(vs) + 30}px">${items.map(([a, l, danger]) => `<button role="menuitem" data-act="${a}" data-v="${r.id}"${danger ? ' class="danger"' : ""}>${l}</button>`).join("")}</div>`;
      if (S.waitPop === r.id && canSeeWaitList(r)) menuHtml = `<div class="menu waitpop" role="region" aria-label="대기자 목록" style="top:${top(vs) + 30}px">
        <div class="wp-head"><strong>대기자 ${waitersFor(r).length}명</strong><span>이 시간대 예약자·대기자·관리자만 볼 수 있어요</span></div>
        ${waitersFor(r).map((w, i) => { const me = S.myWaits.has(w.id) || S.waitLive.has(w.id); const t0 = new Date(w.startMs), t1 = new Date(w.endMs);
          return `<div class="wp-row"><span class="wp-n">${i + 1}</span><span class="grow"><strong>${me ? esc(w.display) + " (나)" : anonLabel(w.display, w.anon, "wait", w.id)}</strong><br><span class="hint">${hm(t0.getHours() * 60 + t0.getMinutes())}–${hm(t1.getHours() * 60 + t1.getMinutes())} 희망${w.status === "offered" ? " · 차례 알림 받음" : ""}</span></span>
          ${me ? `<button class="btn" data-act="waitCancel" data-v="${w.id}">대기 취소</button>` : (S.myRes.has(r.id) || isAdmin(S.profile)) ? `<button class="iconbtn" data-act="dmWait" data-v="${w.id}" aria-label="${esc(w.display)}에게 메시지">${I.msg}</button>` : ""}</div>`; }).join("")}
      </div>`;
      const label = mine ? `${esc(r.display)} (나)` : anonLabel(r.display, r.anon, "res", r.id);
      return `<div class="${cls}" style="top:${top(vs)}px;height:${Math.max(slotPx, top(ve) - top(vs))}px">
        <strong>${label}</strong><span class="t">${fmtRange(r)}</span>
        ${r.status === "pending" ? `<span class="chip amber">밤샘 · 승인 대기</span>` : ""}
        ${r.collectedMs ? `<span class="chip" style="background:#ECFDF3;color:#067647">회수 완료</span>` : ""}
        ${(() => { const n = waitersFor(r).length; if (!n) return ""; return canSeeWaitList(r)
          ? `<button class="chip wait" data-act="waitPop" data-v="${r.id}" aria-expanded="${S.waitPop === r.id}">대기 ${n}명 ▾</button>`
          : `<span class="chip wait">대기 ${n}명</span>`; })()}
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
  if (!S.extendOnly && start >= dayEndMin(ds) + NIGHT_MARGIN) return { ok: false, msg: `밤샘 기준(${hm(dayEndMin(ds) + NIGHT_MARGIN)}) 뒤에는 새로 시작할 수 없어요.`, kind: "err" };
  if (eMs <= sMs) return { ok: false, msg: "끝나는 시각이 시작보다 뒤여야 해요.", kind: "err" };
  if (S.extendOnly) {
    const orig = S.dayRes.find(r => r.id === S.editingId);
    if (orig && eMs <= orig.endMs) return { ok: false, msg: `지금 끝나는 시각(${hm(new Date(orig.endMs).getHours() * 60 + new Date(orig.endMs).getMinutes())})보다 뒤로 골라주세요. 시간표에서 끝 칸을 누르거나 종료를 입력하세요.`, kind: "err" };
    if (eMs <= Date.now()) return { ok: false, msg: "이미 지난 시각이에요.", kind: "err" };
  } else if (sMs < Date.now() - SLOT * MIN) return { ok: false, msg: "지난 시간은 예약할 수 없어요.", kind: "err" };
  const clash = S.dayRes.some(r => r.id !== S.editingId && r.printer === printer && r.startMs < eMs && r.endMs > sMs);
  if (clash) return { ok: false, clash: true, msg: S.extendOnly ? "뒤 예약과 겹쳐요. 뒤 예약자에게 양해를 구해서 합의되면 연장돼요." : "다른 예약과 겹쳐요. 대기를 걸어두면 그 시간이 비었을 때 알려줘요.", kind: "err" };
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
    <div class="caution"><div class="between"><strong style="color:var(--ink)">주의사항</strong><button class="linkbtn" style="padding:0;font-size:12px;color:var(--accent)" data-act="go" data-v="notice">전체 보기</button></div><ul>${rulesList().slice(0, 3).map(r => `<li>${esc(r)}</li>`).join("")}</ul></div>
    ${chk.clash && !S.extendOnly && !S.editingId ? `<button class="btn block grow" data-act="wait">이 시간에 대기 걸기</button>` : ""}
    ${chk.clash && S.extendOnly ? `<button class="btn block grow" data-act="extendReq">뒤 예약자에게 연장 요청하기</button>` : ""}
    <button class="btn primary block ${chk.clash ? "" : "grow"}" data-act="reserve" ${chk.ok && !S.busy ? "" : "disabled"}>${S.busy ? "저장 중…" : sel ? S.extendOnly ? `${sel.end > 1440 ? "다음 날 " : ""}${hm(sel.end)}까지 연장` : `${hm(sel.start)} – ${sel.end > 1440 ? "다음 날 " : ""}${hm(sel.end)} ${S.editingId ? "으로 수정" : "예약하기"}` : "예약하기"}</button>
  </aside>`;
}
function firstOnPrinter() { return S.printers.p1 ? 1 : S.printers.p2 ? 2 : 1; }

/* ---------- 메시지 (2단계: 관리자 알림만, 3단계에서 대화로 확장) ---------- */
function notesView() {
  const rooms = allRooms();
  const lr = lastRead();
  const isAdminView = S.openRoom === "__admin";
  const open = !isAdminView && S.openRoom ? (S.rooms.get(S.openRoom) || S.adminRooms.find(r => r.id === S.openRoom)) : null;
  const tm = ms => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${hm(d.getHours() * 60 + d.getMinutes())}`; };
  const adminId = myAdminRoomId(), adminRoom = adminId && S.rooms.get(adminId);
  const lastNote = S.notes.filter(n => !n.roomId)[0];
  const adminPreview = [lastNote && { ms: lastNote.createdMs, t: lastNote.text }, adminRoom?.lastMs && { ms: adminRoom.lastMs, t: adminRoom.lastText }].filter(Boolean).sort((x, y) => y.ms - x.ms)[0];
  const list = `<aside class="rooms">
    <button class="room admin${isAdminView ? " on" : ""}" data-act="openRoom" data-v="__admin"><span class="av">${I.admin}</span><span class="rt"><strong>관리자</strong><span>${esc(adminPreview?.t || "자동 알림과 관리자 문의가 여기 와요")}</span></span>
      ${adminUnread() ? `<i class="ud"></i>` : ""}</button>
    ${rooms.map(r => `<button class="room${S.openRoom === r.id ? " on" : ""}" data-act="openRoom" data-v="${r.id}"><span class="av">${I.me}</span><span class="rt"><strong>${roomTitleHtml(r)}</strong><span>${esc(r.lastText || "아직 메시지가 없어요")}</span></span>
      ${r.lastMs && r.lastSide !== mySide(r) && r.lastMs > (lr[r.id] || 0) ? `<i class="ud"></i>` : ""}</button>`).join("")}
  </aside>`;

  // 내 메시지는 옆의 ⋮를 누르면 "삭제"가 나옴 (삭제하면 상대 화면에서도 사라지고, 목록 미리보기·안 읽음 표시도 같이 정리됨)
  const bubble = (m, mine, extra = "") => `<div class="bub-row ${mine ? "me" : ""}">
      ${mine && m.id ? `<span class="bub-act">${S.msgMenu === m.id ? `<button class="btn danger-sm" data-act="msgDel" data-v="${m.id}">삭제</button>` : ""}<button class="iconbtn sm" data-act="msgMenu" data-v="${m.id}" aria-label="메시지 메뉴">${I.dots}</button></span>` : ""}
      <div class="bub ${mine ? "me" : ""}${m.type && m.type !== "text" && m.type !== "answer" ? " special" : ""}">
      ${!mine ? `<span class="who">${m.anon && m.side === "a" && S.curRoomId ? anonLabel(m.display, true, "room", S.curRoomId) : esc(m.display)}</span>` : ""}${extra}
      <span class="txt">${esc(m.text)}</span>${m.btns || ""}<span class="tm">${tm(m.ms)}</span></div></div>`;

  let main = "";
  if (isAdminView) {
    // 자동 알림 + 내 관리자 문의방 메시지를 시간순으로 합침
    const items = [
      ...S.notes.filter(n => !n.roomId).map(n => {
        const w = S.waitLive.get(n.resId);
        const offer = w && w.status === "offered" && w.offerExpiresMs > Date.now() && !w.ownerRes;
        const r = S.myLive.get(n.resId);
        const btns = [offer ? `<button class="btn primary" data-act="acceptOffer" data-v="${w.id}">확정하기</button>` : "",
          r ? `<button class="btn" data-act="goRes" data-v="${r.id}">예약 보러 가기</button>` : ""].join("");
        return { ms: n.createdMs || 0, html: bubble({ display: "관리자", text: n.text, ms: n.createdMs || 0, btns: btns ? `<div class="qa">${btns}</div>` : "" }, false, `<span class="auto">자동 알림</span>`) };
      }),
      ...(adminId ? S.roomMsgs.map(m => ({ ms: m.ms, html: bubble(m, m.side === "a") })) : [])
    ].sort((x, y) => x.ms - y.ms);
    const to = S.inqTo || (S.inqTo = adminRoom?.to || ["teacher"]);
    const anon = adminId ? myRoomAnon(adminRoom || { id: adminId, kind: "admin" }) : (S.inqAnon ?? !!S.profile.anonDefault);
    const ai = S.adminInfo;
    const card = (key, name, sub) => `<button type="button" class="pcard${to.includes(key) ? " on" : ""}" data-act="pickTo" data-v="${key}" aria-pressed="${to.includes(key)}">
        <span class="av">${I.me}</span><span class="rt"><strong>${esc(name)}</strong><span>${esc(sub)}</span></span>${to.includes(key) ? `<span class="ck">✓</span>` : ""}</button>`;
    const picker = (!adminId || S.pickTo) ? `<div class="picker">
        <span class="hint">받는 사람 (둘 다 고르면 셋이 함께 보는 방이 돼요)</span>
        <div class="pcards">${card("teacher", ai.teacherName ? ai.teacherName + " 쌤" : "선생님 관리자", ai.teacherPlace || "위치 미입력")}${card("sa", ai.saName || "기장", ai.saNo ? splitNo(ai.saNo) : "학생 관리자")}</div>
        ${adminId ? `<button class="btn" data-act="saveTo">받는 사람 저장</button>` : ""}</div>` : "";
    main = `<section class="chat"><div class="chat-head">
        <button class="iconbtn back" data-act="openNotes" aria-label="뒤로">${I.left}</button>
        <div class="grow"><strong>관리자</strong><br><span class="hint">${adminRoom ? esc(adminRoom.bTitle.replace("관리자 문의 · ", "")) : "자동 알림 · 관리자 문의"}</span></div>
        <div class="anon-tg"><button class="switch" role="switch" aria-checked="${anon}" aria-label="익명으로 문의" data-act="${adminId ? "roomAnon" : "inqAnon"}" data-v="${adminId || ""}"></button><span>익명</span></div>
        <button class="iconbtn" data-act="roomMenu" aria-label="대화 메뉴">${I.dots}</button>
      </div>
      ${anon ? `<div class="anon-bar">관리자에게 '익명'으로 보여요 · 선생님 관리자·제작자는 실명을 볼 수 있어요</div>` : ""}
      ${S.roomMenu ? `<div class="menu" style="top:56px;right:12px">${adminId ? `<button data-act="pickToggle">받는 사람 바꾸기</button>` : ""}<button data-act="roomMenuClose">닫기</button></div>` : ""}
      ${picker}
      <div class="chat-body">${items.map(x => x.html).join("") || `<p class="empty">예약이 승인·취소·중지되거나 대기 차례가 오면 여기에 자동 알림이 와요.<br>궁금한 게 있으면 아래에 적어서 관리자에게 문의하세요.</p>`}</div>
      <form class="chat-input" data-form="send"><label class="grow"><span class="sr">관리자에게 문의</span><input name="text" autocomplete="off" maxlength="500" placeholder="관리자에게 문의하기" required></label>
        <button class="btn primary" type="submit">보내기</button></form>
    </section>`;
  } else if (open) {
    const side = mySide(open), anon = myRoomAnon(open);
    const answered = id => S.roomMsgs.find(x => x.type === "answer" && x.data?.ref === id);
    const msgs = S.roomMsgs.map(m => {
      const mine = m.side === side;
      const ans = (m.type === "favor" || m.type === "extend") ? answered(m.id) : null;
      const btns = !mine && !ans && (m.type === "favor" || m.type === "extend")
        ? `<div class="qa"><button class="btn primary" data-act="answer" data-v="${m.id}" data-a="yes">${m.type === "extend" ? "수락" : "해줄게요"}</button><button class="btn" data-act="answer" data-v="${m.id}" data-a="no">${m.type === "extend" ? "거절" : "어려워요"}</button></div>` : "";
      const tag = m.type === "favor" ? `<span class="tagline">출력물 회수 부탁</span>` : m.type === "extend" ? `<span class="tagline">연장 요청</span>` : "";
      return bubble({ ...m, btns }, mine, tag);
    }).join("");
    main = `<section class="chat"><div class="chat-head">
        <button class="iconbtn back" data-act="openNotes" aria-label="뒤로">${I.left}</button>
        <div class="grow"><strong>${roomTitleHtml(open)}</strong>${open.kind === "admin" && side === "b" ? `<br><span class="hint">관리자 문의</span>` : ""}</div>
        ${open.kind === "admin" && side === "b" ? "" : `<div class="anon-tg"><button class="switch" role="switch" aria-checked="${anon}" aria-label="이 대화에서 익명" data-act="roomAnon" data-v="${open.id}"></button><span>익명</span></div>`}
        <button class="iconbtn" data-act="roomMenu" aria-label="대화 메뉴">${I.dots}</button>
      </div>
      ${anon ? `<div class="anon-bar">상대에게 '익명'으로 보여요 · 선생님 관리자·제작자는 실명을 볼 수 있어요</div>` : ""}
      ${S.roomMenu ? `<div class="menu" style="top:56px;right:12px">${open.kind === "res" ? `<button data-act="roomGoRes" data-v="${open.refId}">예약 보러 가기</button>` : ""}<button data-act="roomMenuClose">닫기</button></div>` : ""}
      <div class="chat-body">${msgs || `<p class="empty">첫 메시지를 보내보세요.</p>`}</div>
      <form class="chat-input" data-form="send"><label class="grow"><span class="sr">메시지 입력</span><input name="text" autocomplete="off" maxlength="500" placeholder="메시지 보내기" required></label>
        <button class="btn primary" type="submit">보내기</button></form>
    </section>`;
  } else {
    main = `<section class="chat"><p class="empty" style="margin:auto">왼쪽에서 대화를 골라주세요.</p></section>`;
  }
  return `<div class="head"><h1>메시지</h1></div><div class="msg-page${S.openRoom ? " in-room" : ""}">${list}${main}</div>`;
}

/* ---------- 관리자 ---------- */
function adminCount() {
  const p = S.profile; if (!isAdmin(p)) return 0;
  return S.admin.pending.length + (isTeacherAdmin(p) ? S.admin.teachers.filter(t => !t.approved && !t.rejected).length : 0);
}
function adminView() {
  const p = S.profile, T = isTeacherAdmin(p);
  const pend = S.admin.pending.map(r => `<div class="it amber"><span class="grow"><strong>${anonLabel(r.display, r.anon, "res", r.id)}</strong> · 프린터${r.printer}<br>
      <span style="font-size:13px">${dateLabel(ymd(new Date(r.startMs)))} ${fmtRange(r)}</span></span>
      ${T ? `<button class="btn" data-act="reject" data-v="${r.id}">거절</button><button class="btn primary" data-act="approve" data-v="${r.id}">승인</button>` : `<span class="hint">선생님 승인 대기</span>`}</div>`).join("");
  const waitT = S.admin.teachers.filter(t => !t.approved && !t.rejected).map(t => `<div class="it"><span class="grow"><strong>${esc(t.name)} 쌤</strong> 가입 신청</span>
      ${T ? `<button class="btn" data-act="teacherReject" data-v="${t.uid}">거절</button><button class="btn primary" data-act="teacherApprove" data-v="${t.uid}">승인</button>` : ""}</div>`).join("");
  const today = ymd(new Date());
  const days = Object.entries(S.daySet).filter(([d]) => d >= today).sort().map(([d, v]) => `<div class="it"><span class="grow"><strong>${dateLabel(d)}</strong>
      ${v.type === "holiday" ? `<span class="tag">휴일${v.neis ? " · 나이스" : ""}</span>` : `<span class="tag short">단축 · 일과 종료 ${hm(v.endMin)}</span>`} ${esc(v.note || "")}</span>
      <button class="btn" data-act="dayDel" data-v="${d}">삭제</button></div>`).join("");
  const adminT = S.admin.teachers.filter(t => t.adminTeacher);
  const others = S.admin.teachers.filter(t => t.approved && !t.adminTeacher);
  const sa = S.admin.studentAdmins;
  const badge = n => n ? `<span class="badge static">${n}</span>` : "";
  if (S.accounts) return accountsView();
  return `<div class="head"><h1>관리자</h1><span class="chip" style="background:var(--accent-soft);color:var(--accent-ink)">${p.creator ? "제작자" : p.adminTeacher ? "선생님 관리자" : "학생 관리자"}로 보는 중</span>
    <button class="btn" style="margin-left:auto;height:40px" data-act="exportOpen">사용 기록 받기</button>
    <button class="btn" style="height:40px" data-act="accounts">계정 관리</button></div>
  ${S.exportOpen ? exportPanel() : ""}
  <div class="admin-page">
    <section class="card a-ov"><h1>밤샘 승인 대기 ${badge(S.admin.pending.length)}</h1>
      <div class="scroll list">${pend || `<p class="empty">승인할 예약이 없어요.</p>`}</div></section>

    <section class="card a-tj"><h1>선생님 가입 승인 ${badge(S.admin.teachers.filter(t => !t.approved && !t.rejected).length)}</h1>
      <div class="scroll list">${T ? "" : `<p class="hint" style="margin:0">승인은 선생님 관리자만 할 수 있어요.</p>`}${waitT || `<p class="empty">신청이 없어요.</p>`}</div></section>

    <section class="card a-day"><h1>휴일 · 단축일</h1>
      <div class="day-split">
      <div class="day-form">
      <form class="list" data-form="day">
        <div class="row2"><label class="field">날짜<input type="date" name="date" required min="${today}"></label>
          <label class="field">종류<select name="type"><option value="short">단축 (일과 종료 변경)</option><option value="holiday">휴일 (예약 막기)</option></select></label></div>
        <div class="row2"><label class="field">단축일 일과 종료<input type="time" name="end" step="600" value="12:20"></label>
          <label class="field">메모<input name="note" maxlength="20" placeholder="예: 기말고사"></label></div>
        <button class="btn primary" type="submit">등록</button>
        <p class="hint" style="margin:0">휴일로 지정하면 그날 시작하는 예약은 취소되고, 단축일로 바뀌어 밤샘이 된 예약은 승인 대기로 바뀌어요. 주말은 자동으로 막혀요.</p>
      </form>
      <form class="iform" data-form="neis"><label for="f-neis">나이스 인증키 (휴일 자동 불러오기)</label>
        ${S.profile.creator
          ? `<div class="irow"><input id="f-neis" name="key" value="${esc(S.school?.neisKey || "")}" placeholder="open.neis.go.kr에서 무료 발급" autocomplete="off"><button class="btn" type="submit">저장</button></div>`
          : `<div class="irow"><input id="f-neis" value="${S.school?.neisKey ? "****" : "미등록"}" disabled><span class="hint" style="flex:none">제작자만 바꿀 수 있어요</span></div>`}
        <span class="hint">${S.school?.syncedMs ? `마지막으로 불러온 날: ${dateLabel(ymd(new Date(S.school.syncedMs)))} · 일주일마다 자동으로 다시 불러와요` : "키를 넣으면 앞으로 4개월 휴업일·공휴일을 자동으로 휴일로 지정해요"}</span></form>
      ${S.school?.neisKey ? `<button class="btn" data-act="neisSync" ${S.neisRunning ? "disabled" : ""}>${S.neisRunning ? "불러오는 중…" : "지금 나이스에서 불러오기"}</button>` : ""}
      </div>
      <div class="day-list"><span class="hint">등록된 날 (나이스에서 불러온 날 포함)</span>${days || `<p class="empty">등록된 날이 없어요.</p>`}</div>
      </div></section>

    <section class="card a-info"><h1>관리자 정보</h1>
      <div class="scroll">
      <p class="hint" style="margin:0">안내 화면에서 모든 사용자에게 보여요.</p>
      <div class="it"><span class="grow"><span class="hint">선생님 관리자</span><br><strong>${adminT.map(t => esc(t.name) + " 쌤").join(", ") || "아직 없음"}</strong><br>${esc(S.adminInfo.teacherPlace || "위치 미입력")}</span></div>
      ${T ? `<form class="iform" data-form="place"><label for="f-place">선생님 위치</label><div class="irow"><input id="f-place" name="place" maxlength="30" value="${esc(S.adminInfo.teacherPlace || "")}" placeholder="2층 1교무실"><button class="btn" type="submit">저장</button></div></form>
      <form class="iform" data-form="transfer"><label for="f-tr">관리자 권한 넘겨주기</label><div class="irow"><select id="f-tr" name="uid" required><option value="">선생님 선택</option>${others.map(t => `<option value="${t.uid}">${esc(t.name)} 쌤</option>`).join("")}</select><button class="btn" type="submit">넘기기</button></div><span class="hint">가입 승인된 선생님에게만 넘길 수 있어요</span></form>` : ""}
      <div class="it"><span class="grow"><span class="hint">학생 관리자 (기장)</span><br><strong>${sa.map(u => `${esc(u.name)}<br>${splitNo(u.studentNo)}`).join("<br>") || "아직 없음"}</strong></span>
        ${T && sa.length ? `<button class="btn" data-act="saClear">해제</button>` : ""}</div>
      ${T ? `<form class="iform" data-form="sa"><label for="f-sa">기장 지정 (학번 4자리)</label><div class="irow"><input id="f-sa" name="no" inputmode="numeric" pattern="[1-3][0-9][0-9]{2}" maxlength="4" required placeholder="2315"><button class="btn" type="submit">지정</button></div></form>` : ""}
      </div>
    </section>
  </div>`;
}

/* ---------- 사용 기록 엑셀 받기 (관리자) ---------- */
function ym(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
const EXP_COLS = ["날짜", "요일", "프린터", "시작", "종료", "사용 시간", "사용 시간(분)", "예약자", "학년·반·번호", "익명 예약", "상태", "밤샘", "회수 완료"];
function exportPanel() {
  const now = new Date(), cy = now.getFullYear();
  // 첫 기록이 있는 해부터 올해까지
  if (S.firstYear == null && !S.firstYearLoading) {
    S.firstYearLoading = true;
    getDocs(query(collection(db, "reservations"), orderBy("startMs"), limit(1))).then(sn => {
      S.firstYear = sn.docs[0] ? new Date(sn.docs[0].data().startMs).getFullYear() : cy; render();
    }).catch(() => { S.firstYear = cy; render(); });
  }
  const fy = Math.min(S.firstYear ?? cy, cy);
  const years = []; for (let y = cy; y >= fy; y--) years.push(y);
  const ys = S.expYears || (S.expYears = new Set([cy]));
  const ms = S.expMonths || (S.expMonths = new Set([now.getMonth() + 1]));
  const cs = S.expCols || (S.expCols = new Set(EXP_COLS));
  const box = (act, v, on, label, cls = "") => `<label class="mbox${on ? " on" : ""}${cls}"><input type="checkbox" data-act="${act}" data-v="${v}" ${on ? "checked" : ""}> ${label}</label>`;
  const ready = ys.size && ms.size && cs.size;
  const yLabel = ys.size === years.length && years.length > 1 ? "전체 연도" : [...ys].sort().map(y => y + "년").join("·");
  const mLabel = ms.size === 12 ? "전체" : [...ms].sort((a, b) => a - b).join("·") + "월";
  return `<div class="sheet-back" data-act="exportOpen"></div><form class="settings export" data-form="export" role="dialog" aria-label="사용 기록 받기">
    <div class="between"><h2>사용 기록 받기</h2><button type="button" class="iconbtn" data-act="exportOpen" aria-label="닫기">${I.x}</button></div>
    <p class="hint" style="margin:0">고른 연도·달의 예약을 엑셀로 받아요. 달마다 시트가 따로 생기고, 맨 앞에 요약 시트가 있어요.</p>
    <fieldset class="months"><legend>연도 (첫 기록 ${fy}년부터)</legend>
      ${box("expYearAll", "", ys.size === years.length, "전체 연도", " all")}
      ${years.map(y => box("expYear", y, ys.has(y), y + "년")).join("")}</fieldset>
    <fieldset class="months"><legend>달 (고른 연도마다 적용)</legend>
      ${box("expAll", "", ms.size === 12, "전체 (1~12월)", " all")}
      ${Array.from({ length: 12 }, (_, i) => i + 1).map(m => box("expMonth", m, ms.has(m), m + "월")).join("")}</fieldset>
    <fieldset class="months cols"><legend>엑셀에 넣을 항목</legend>
      ${box("expColAll", "", cs.size === EXP_COLS.length, "전체 항목", " all")}
      ${EXP_COLS.map((c, i) => box("expCol", i, cs.has(c), c)).join("")}</fieldset>
    <label class="check"><input type="checkbox" data-act="expCancel" ${S.expCancelled ? "checked" : ""}> 취소·거절·밀려난 예약도 넣기</label>
    <p class="hint" style="margin:0">${canSeeReal() ? "익명 예약도 실명으로 들어가요." : "익명 예약은 '익명'으로 들어가요 (실명은 선생님 관리자·제작자만)."}</p>
    <button class="btn primary" type="submit" ${S.exporting || !ready ? "disabled" : ""}>${S.exporting ? "만드는 중…" : ready ? `엑셀 받기 (${yLabel} ${mLabel})` : "연도·달·항목을 하나 이상 골라주세요"}</button>
  </form>`;
}
async function exportUsage(years, months, cols, withCancelled) {
  years = [...years].sort(); months = [...months].sort((a, b) => a - b);
  const colIdx = EXP_COLS.map((c, i) => cols.has(c) ? i : -1).filter(i => i >= 0);
  if (!years.length || !months.length || !colIdx.length) throw new Error("연도·달·항목을 골라주세요");
  const picks = years.flatMap(y => months.map(m => new Date(y, m - 1, 1)));   // 시트 순서
  const picked = new Set(picks.map(ym));
  const from = picks[0], last = picks[picks.length - 1], to = new Date(last.getFullYear(), last.getMonth() + 1, 1);
  S.exporting = true; render();
  try {
    const XLSX = await import("https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs");
    const snap = await getDocs(query(collection(db, "reservations"), where("startMs", ">=", from.getTime()), where("startMs", "<", to.getTime())));
    const KO = { confirmed: "확정", pending: "밤샘 승인 대기", cancelled: "취소", rejected: "밤샘 거절", pushed: "밀려남", suspended: "프린터 중지로 보류" };
    let list = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => picked.has(ym(new Date(r.startMs))));
    if (!withCancelled) list = list.filter(r => ["confirmed", "pending", "suspended"].includes(r.status));
    list.sort((a, b) => a.startMs - b.startMs);
    const names = new Map();
    if (canSeeReal()) {
      for (let i = 0; i < list.length; i += 20) {
        await Promise.all(list.slice(i, i + 20).map(async r => {
          try { const o = await getDoc(doc(db, "reservations", r.id, "private", "owner")); names.set(r.id, o.exists() ? o.data().realName : r.display); } catch { names.set(r.id, r.display); }
        }));
      }
    }
    const t = ms => { const d = new Date(ms); return hm(d.getHours() * 60 + d.getMinutes()); };
    const byMonth = new Map();
    for (const r of list) {
      const sd = new Date(r.startMs), key = ym(sd);
      const real = names.get(r.id) || r.display;
      const m = /^(\d{4}) (.+)$/.exec(real);
      const mins = Math.round((r.endMs - r.startMs) / MIN);
      const full = [ymd(sd), WD[sd.getDay()], `프린터${r.printer}`, t(r.startMs),
        (ymd(new Date(r.endMs)) !== ymd(sd) ? "다음 날 " : "") + t(r.endMs),
        `${Math.floor(mins / 60)}시간 ${mins % 60}분`, mins,
        m ? m[2] : real, m ? splitNo(m[1]) : (real.endsWith("쌤") ? "선생님" : ""),
        r.anon ? "예" : "", KO[r.status] || r.status, isNight(r.startMs, r.endMs) ? "예" : "", r.collectedMs ? "예" : ""];
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key).push({ row: colIdx.map(i => full[i]), r, mins });
    }
    const wb = XLSX.utils.book_new();
    const sum = [["월", "예약 수", "프린터1 사용 시간(분)", "프린터2 사용 시간(분)", "합계(시간)", "밤샘 수", "취소·거절·밀려남"]];
    for (const d of picks) {
      const items = byMonth.get(ym(d)) || [];
      const live = items.filter(x => ["confirmed", "pending", "suspended"].includes(x.r.status));
      const p1 = live.filter(x => x.r.printer === 1).reduce((a, x) => a + x.mins, 0), p2 = live.filter(x => x.r.printer === 2).reduce((a, x) => a + x.mins, 0);
      sum.push([`${d.getFullYear()}년 ${d.getMonth() + 1}월`, live.length, p1, p2, Math.round((p1 + p2) / 6) / 10,
        live.filter(x => isNight(x.r.startMs, x.r.endMs)).length, items.length - live.length]);
    }
    const ws0 = XLSX.utils.aoa_to_sheet(sum); ws0["!cols"] = [14, 10, 20, 20, 12, 10, 16].map(w => ({ wch: w }));
    XLSX.utils.book_append_sheet(wb, ws0, "요약");
    const widths = [12, 5, 9, 7, 13, 12, 11, 12, 16, 9, 16, 6, 9];
    for (const d of picks) {
      const rows = (byMonth.get(ym(d)) || []).map(x => x.row);
      const ws = XLSX.utils.aoa_to_sheet([colIdx.map(i => EXP_COLS[i]), ...(rows.length ? rows : [["이 달은 예약이 없어요"]])]);
      ws["!cols"] = colIdx.map(i => ({ wch: widths[i] }));
      XLSX.utils.book_append_sheet(wb, ws, `${d.getFullYear()}년 ${d.getMonth() + 1}월`);
    }
    const yName = years.length > 1 ? `${years[0]}-${years[years.length - 1]}년` : `${years[0]}년`;
    XLSX.writeFile(wb, `3D프린터_사용기록_${yName}_${months.length === 12 ? "전체" : months.join("·") + "월"}.xlsx`);
    toast(`엑셀을 받았어요 (예약 ${list.length}건)`);
  } finally { S.exporting = false; render(); }
}

/* ---------- 4단계: 계정 관리 (학생 목록 / 선생님 목록) ---------- */
function accountsView() {
  const T = isTeacherAdmin(S.profile), tab = S.accTab || "student";
  const users = (S.allUsers || []).filter(u => u.role === tab);
  const sorted = tab === "student" ? users.sort((a, b) => String(a.studentNo).localeCompare(String(b.studentNo))) : users.sort((a, b) => a.name.localeCompare(b.name));
  const sy = schoolYear();
  const rows = sorted.map(u => {
    const tags = [u.creator && "제작자", u.adminTeacher && "선생님 관리자", u.studentAdmin && "기장", u.role === "teacher" && !u.approved && !u.adminTeacher && (u.rejected ? "거절됨" : "승인 대기")].filter(Boolean);
    const grad = u.role === "student" && !u.creator && String(u.studentNo)[0] === "3" ? (u.noYear ? `${u.noYear + 1}년 3월 1일에 자동 삭제` : "학번 수정 시점 기록 없음") : "";
    const canDel = T && !u.creator && u.uid !== S.user.uid;
    return `<div class="it"><span class="grow"><strong>${esc(u.role === "teacher" ? u.name + " 쌤" : u.name)}</strong>${tags.map(t => ` <span class="chip" style="background:#F0F2F5;color:var(--muted)">${t}</span>`).join("")}
      <br><span class="hint">${u.role === "student" ? splitNo(u.studentNo) : ""}${grad ? ` · ${grad}` : ""}</span></span>
      ${canDel ? `<button class="linkbtn danger" data-act="delUser" data-v="${u.uid}">삭제</button>` : ""}</div>`;
  }).join("");
  return `<div class="head"><button class="iconbtn" data-act="accountsClose" aria-label="관리자로 돌아가기">${I.left}</button><h1>계정 관리</h1></div>
    <div class="me-page"><section class="card" style="max-width:860px;margin:0 auto;width:100%">
      <div class="seg" role="tablist"><button role="tab" data-act="accTab" data-v="student" aria-pressed="${tab === "student"}">학생 ${(S.allUsers || []).filter(u => u.role === "student").length}</button>
        <button role="tab" data-act="accTab" data-v="teacher" aria-pressed="${tab === "teacher"}">선생님 ${(S.allUsers || []).filter(u => u.role === "teacher").length}</button></div>
      <p class="hint" style="margin:0">${T ? "삭제하면 그 사람은 다시 로그인할 때 가입부터 새로 해요. 제작자 계정은 지울 수 없어요." : "학생 관리자는 목록만 볼 수 있어요."}
        3학년은 졸업 뒤 ${sy + 1}년 3월부터 자동으로 지워져요(제작자 제외).</p>
      <div class="list">${rows || `<p class="empty">계정이 없어요.</p>`}</div>
    </section></div>`;
}
// 졸업생 자동 정리: 3학년 학번을 이전 학년도에 마지막으로 정한 학생 → 3월이 지나면 삭제 (선생님 관리자·제작자 화면에서 실행)
async function cleanupGraduates(list) {
  if (!isTeacherAdmin(S.profile) || S.cleaned) return; S.cleaned = true;
  const sy = schoolYear();
  const olds = list.filter(u => u.role === "student" && !u.creator && String(u.studentNo)[0] === "3" && u.noYear && u.noYear < sy);
  for (const u of olds) { try { await deleteDoc(doc(db, "users", u.uid)); } catch (e) { console.warn(e); } }
  if (olds.length) toast(`졸업한 학생 계정 ${olds.length}개를 정리했어요`);
}

/* ---------- 4단계: 안내 (공지사항 + 주의사항 + 관리자 정보) ---------- */
function newNotice() {
  const latest = (S.notices || [])[0]?.createdMs || 0;
  try { return latest > Number(localStorage.getItem("noticeSeen") || 0); } catch { return false; }
}
function noticeView() {
  try { const latest = (S.notices || [])[0]?.createdMs || 0; if (latest) localStorage.setItem("noticeSeen", String(latest)); } catch { }
  const A = isAdmin(S.profile), ai = S.adminInfo;
  const list = [...(S.notices || [])].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.createdMs - a.createdMs);
  const fresh = ms => Date.now() - ms < 3 * 86400000;
  const editing = S.noticeEdit; // null | "new" | id
  const cur = editing && editing !== "new" ? list.find(n => n.id === editing) : null;
  const form = editing ? `<form class="card notice-form" data-form="notice" novalidate>
      <strong style="font-size:15px">${cur ? "공지 수정" : "새 공지"}</strong>
      <label class="field">제목<input name="title" required maxlength="60" value="${esc(cur?.title || "")}"></label>
      <label class="field">내용<textarea name="body" class="ta" rows="5" maxlength="2000" required>${esc(cur?.body || "")}</textarea></label>
      <label class="check"><input type="checkbox" name="pinned" ${cur?.pinned ? "checked" : ""}> 맨 위에 고정</label>
      <div class="form-btns"><button class="btn" type="button" data-act="noticeCancel">취소</button><button class="btn primary" type="submit">저장하기</button></div>
    </form>` : "";
  const items = list.map(n => {
    const d = new Date(n.createdMs), open = S.noticeOpen === n.id;
    return `<article class="notice${n.pinned ? " pinned" : ""}">
      <button class="notice-h" data-act="noticeOpen" data-v="${n.id}" aria-expanded="${open}">
        ${fresh(n.createdMs) ? `<span class="chip new">NEW</span>` : ""}${n.pinned ? `<span class="chip pin">고정</span>` : ""}<strong>${esc(n.title)}</strong></button>
      <p class="${open ? "" : "clamp"}">${esc(n.body)}</p>
      <div class="notice-f"><span class="hint">${esc(n.author || "관리자")} · ${d.getMonth() + 1}월 ${d.getDate()}일</span></div>
      ${A ? `<button class="kebab" data-act="noticeMenu" data-v="${n.id}" aria-label="공지 메뉴" aria-haspopup="menu" aria-expanded="${S.noticeMenu === n.id}">${I.dots}</button>` : ""}
      ${A && S.noticeMenu === n.id ? `<div class="menu" role="menu" style="top:40px;right:8px">
        <button role="menuitem" data-act="noticeEdit" data-v="${n.id}">수정</button>
        <button role="menuitem" data-act="noticePin" data-v="${n.id}">${n.pinned ? "고정 풀기" : "고정하기"}</button>
        <button role="menuitem" class="danger" data-act="noticeDel" data-v="${n.id}">삭제</button></div>` : ""}
    </article>`;
  }).join("");
  const rules = rulesList();
  const rulesBox = S.rulesEdit
    ? `<form data-form="rules" class="list"><label class="field">한 줄에 하나씩<textarea name="items" class="ta" rows="8" maxlength="2000">${esc(rules.join("\n"))}</textarea></label>
        <div class="form-btns"><button class="btn" type="button" data-act="rulesCancel">취소</button><button class="btn primary" type="submit">저장하기</button></div></form>`
    : `<ol class="rules-list">${rules.map(r => `<li>${esc(r)}</li>`).join("")}</ol>`;
  return `<div class="head"><h1>안내</h1>
      <div class="admin-chips">
        <span class="achip"><span class="chip" style="background:var(--accent-soft);color:var(--accent-ink)">관리자</span><strong>${esc(ai.teacherName ? ai.teacherName + " 쌤" : "선생님 관리자")}</strong><span class="hint">${esc(ai.teacherPlace || "")}</span></span>
        <span class="achip"><span class="chip" style="background:#F0F2F5;color:var(--muted)">기장</span><strong>${esc(ai.saName || "미지정")}</strong><span class="hint">${ai.saNo ? splitNo(ai.saNo) : ""}</span></span>
      </div></div>
    <div class="notice-page">
      <section class="card notice-card"><h1 style="font-size:18px">공지사항</h1>
        <div class="scroll">${form}${items || `<p class="empty">공지가 없어요.</p>`}</div>
        ${A && !editing ? `<button class="fab" data-act="noticeNew" aria-label="새 공지 쓰기"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>` : ""}</section>
      <section class="card"><div class="between"><h1 style="font-size:18px">주의사항</h1>${A && !S.rulesEdit ? `<button class="btn sm" data-act="rulesEdit">수정</button>` : ""}</div>
        <div class="scroll">${rulesBox}<p class="hint" style="margin:0">예약창에는 위의 1~3번이 짧게 보여요.</p></div></section>
    </div>`;
}

/* ---------- 4단계: 나이스 학사일정에서 휴일 불러오기 ---------- */
const SCHOOL_NAME = "안양여자고등학교";
async function syncNeis(silent) {
  if (S.neisRunning) return; S.neisRunning = true;
  try {
    const sc = S.school || {};
    if (!sc.neisKey) throw new Error("나이스 인증키를 먼저 넣어주세요");
    let office = sc.office, code = sc.code;
    if (!office || !code) {
      const r = await fetch(`https://open.neis.go.kr/hub/schoolInfo?KEY=${encodeURIComponent(sc.neisKey)}&Type=json&SCHUL_NM=${encodeURIComponent(SCHOOL_NAME)}`);
      const j = await r.json();
      const row = j.schoolInfo?.[1]?.row?.find(x => x.SCHUL_NM === SCHOOL_NAME) || j.schoolInfo?.[1]?.row?.[0];
      if (!row) throw new Error("나이스에서 학교를 찾지 못했어요 (인증키를 확인해 주세요)");
      office = row.ATPT_OFCDC_SC_CODE; code = row.SD_SCHUL_CODE;
    }
    const from = ymd(new Date()).replaceAll("-", ""), to = ymd(addDays(new Date(), 120)).replaceAll("-", "");
    const r2 = await fetch(`https://open.neis.go.kr/hub/SchoolSchedule?KEY=${encodeURIComponent(sc.neisKey)}&Type=json&pSize=500&ATPT_OFCDC_SC_CODE=${office}&SD_SCHUL_CODE=${code}&AA_FROM_YMD=${from}&AA_TO_YMD=${to}`);
    const j2 = await r2.json();
    const rows = j2.SchoolSchedule?.[1]?.row || [];
    let added = 0;
    for (const x of rows) {
      const kind = x.SBTR_DD_SC_NM || "";
      if (!(kind.includes("휴업") || kind.includes("공휴"))) continue;
      const ds = `${x.AA_YMD.slice(0, 4)}-${x.AA_YMD.slice(4, 6)}-${x.AA_YMD.slice(6, 8)}`;
      if (isWeekend(ds) || S.daySet[ds]) continue;   // 주말이거나 관리자가 이미 정한 날은 건드리지 않음
      await saveDaySetting(ds, "holiday", null, (x.EVENT_NM || "휴업일").slice(0, 20), true);
      added++;
    }
    await setDoc(doc(db, "settings", "school"), { office, code, syncedMs: Date.now() }, { merge: true });
    if (!silent || added) toast(`나이스에서 휴일 ${added}일을 불러왔어요`);
  } catch (err) {
    if (!silent) toast(err.message.includes("fetch") ? "나이스에 연결하지 못했어요. 잠시 뒤 다시 해보세요." : err.message);
  } finally { S.neisRunning = false; }
}

/* ---------- 내 정보: 헤더(프로필) + 내 예약 달력, 나머지는 ⚙ 설정 ---------- */
const ST_LABEL = { confirmed: "", pending: "승인 대기", cancelled: "취소됨", rejected: "거절됨", pushed: "밀려남", suspended: "프린터 중지로 보류", waiting: "대기 중", offered: "차례 옴", done: "", expired: "대기 만료" };
function myItems() {
  const res = [...S.myRes.entries()].map(([id, r]) => ({ id, kind: "res", ...r, ...(S.myLive.get(id) || {}) }));
  const ws = [...S.waitLive.values()].filter(w => ["waiting", "offered"].includes(w.status)).map(w => ({ ...w, kind: "wait" }));
  return [...res, ...ws].sort((a, b) => a.startMs - b.startMs);
}
function meView() {
  const p = S.profile, st = p.role === "student";
  const roles = [p.creator && "제작자", p.adminTeacher && "선생님 관리자", p.studentAdmin && "학생 관리자"].filter(Boolean);
  const m = S.meMonth || (S.meMonth = firstOfMonth(new Date()));
  const sel = S.meDay || (S.meDay = ymd(new Date()));
  const items = myItems();
  const byDay = {};
  items.forEach(it => { const d = ymd(new Date(it.startMs)); (byDay[d] = byDay[d] || []).push(it); });
  const start = addDays(m, -m.getDay());
  const cellCount = Math.ceil((m.getDay() + new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate()) / 7) * 7;
  const today = ymd(new Date());
  const pill = it => { const t = new Date(it.startMs); const dead = ["cancelled", "rejected", "pushed", "expired"].includes(it.status);
    return `<span class="pill ${it.kind === "wait" ? "w" : ""} ${it.status === "pending" ? "p" : ""} ${dead ? "x" : ""}">${it.printer} · ${hm(t.getHours() * 60 + t.getMinutes())}</span>`; };
  let cells = "";
  for (let i = 0; i < cellCount; i++) {
    const d = addDays(start, i), ds = ymd(d), list = byDay[ds] || [];
    const cls = ["mday", d.getMonth() !== m.getMonth() ? "other" : "", ds === today ? "today" : "", ds === sel ? "picked" : ""].join(" ");
    cells += `<button class="${cls}" data-act="meDay" data-v="${ds}" aria-label="${dateLabel(ds)}, 내 예약 ${list.length}건"><span class="n">${d.getDate()}</span>${list.slice(0, 2).map(pill).join("")}${list.length > 2 ? `<span class="more">+${list.length - 2}</span>` : ""}</button>`;
  }
  const dayList = (byDay[sel] || []).map(it => {
    const lab = ST_LABEL[it.status] || "";
    return `<div class="it${it.kind === "wait" ? " wait" : ""}"><span class="grow"><strong>프린터${it.printer}</strong> ${it.kind === "wait" ? "<span class=\"chip wait\">대기</span>" : ""}
      <br>${fmtRange(it)}${it.anon ? " · 익명" : ""}${lab ? ` · <span class="hint">${lab}</span>` : ""}
      ${it.kind === "wait" && it.status === "offered" ? `<br><span class="hint" style="color:var(--accent-ink)">${hm(new Date(it.offerExpiresMs).getHours() * 60 + new Date(it.offerExpiresMs).getMinutes())}까지 확정하세요</span>` : ""}</span>
      ${it.kind === "wait" && it.status === "offered" && !it.ownerRes ? `<button class="btn primary" data-act="acceptOffer" data-v="${it.id}">확정</button>` : ""}
      ${it.kind === "wait" && !it.ownerRes ? `<button class="btn" data-act="waitCancel" data-v="${it.id}">대기 취소</button>` : ""}
      <button class="btn" data-act="goRes" data-v="${it.id}">보기</button></div>`;
  }).join("");

  const head = S.meEdit
    ? `<form class="me-head editing" data-form="profile">
        <div class="avatar">${I.me}</div>
        <div class="grow me-fields">
          ${st ? `<label class="field">학번<input name="studentNo" inputmode="numeric" pattern="[1-3][0-9][0-9]{2}" maxlength="4" required value="${esc(p.studentNo)}"></label>` : ""}
          <label class="field">이름<input name="name" required maxlength="20" value="${esc(p.name)}"></label>
        </div>
        <button class="btn" type="button" data-act="meEditCancel">취소</button><button class="btn primary" type="submit">저장</button>
      </form>`
    : `<div class="me-head">
        <div class="avatar">${I.me}</div>
        <div class="grow"><h1>${esc(displayName(p))}</h1><span class="hint">${st ? splitNo(p.studentNo) : "선생님"}${roles.length ? " · " + roles.join(" · ") : ""}</span></div>
        <button class="btn" data-act="meEdit">수정</button>
        <button class="iconbtn" data-act="settings" aria-label="설정" aria-expanded="${!!S.settingsOpen}">${I.gear}</button>
      </div>`;
  const settings = S.settingsOpen ? `<div class="sheet-back" data-act="settings"></div><section class="settings" role="dialog" aria-label="설정">
      <div class="between"><h2>설정</h2><button class="iconbtn" data-act="settings" aria-label="닫기">${I.x}</button></div>
      <div class="between"><span><strong>새 대화를 익명으로 시작</strong><br><span class="hint">대화방마다 따로 바꿀 수도 있어요</span></span>
        <button class="switch" role="switch" aria-checked="${!!p.anonDefault}" aria-label="새 대화 익명 기본값" data-act="anonDefault"></button></div>
      <div class="between"><span><strong>예약도 기본으로 익명</strong><br><span class="hint">예약창의 익명 스위치가 켜진 채로 시작해요</span></span>
        <button class="switch" role="switch" aria-checked="${!!p.anonResDefault}" aria-label="예약 익명 기본값" data-act="anonResDefault"></button></div>
      <button class="linkbtn danger" data-act="logout">로그아웃</button>
    </section>` : "";

  return `<div class="me-wrap">${head}
    <div class="me-body">
      <section class="me-cal" aria-label="내 예약 달력">
        <div class="between"><button class="iconbtn" data-act="meMonth" data-v="-1" aria-label="이전 달">${I.left}</button>
          <strong>${m.getFullYear()}년 ${m.getMonth() + 1}월 내 예약</strong>
          <button class="iconbtn" data-act="meMonth" data-v="1" aria-label="다음 달">${I.right}</button></div>
        <div class="wd">${WD.map(w => `<span>${w}</span>`).join("")}</div>
        <div class="mgrid">${cells}</div>
        <div class="legend-row"><span class="pill">예약</span><span class="pill p">승인 대기</span><span class="pill w">대기</span><span class="pill x">취소·밀려남</span></div>
      </section>
      <section class="me-day"><h2>${dateLabel(sel)}</h2><div class="list">${dayList || `<p class="empty">이 날은 내 예약이 없어요.</p>`}</div></section>
    </div>${settings}</div>`;
}

/* ============ 동작 ============ */
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (S.menuOpen && (!el || el.dataset.act !== "menu")) { S.menuOpen = null; if (!el) { render(); return; } }
  if (S.noticeMenu && (!el || el.dataset.act !== "noticeMenu")) { S.noticeMenu = null; if (!el) { render(); return; } }
  if (S.waitPop && !e.target.closest(".waitpop") && (!el || el.dataset.act !== "waitPop")) { S.waitPop = null; if (!el) { render(); return; } }
  if (!el) return;
  const act = el.dataset.act, v = el.dataset.v;
  if (act === "menu") { S.menuOpen = S.menuOpen === v ? null : v; render(); return; }
  try {
    if (act === "login") await signInWithPopup(auth, new GoogleAuthProvider());
    else if (act === "logout") await signOut(auth);
    else if (act === "role") { S.signupRole = v; render(); }
    else if (act === "go") { S.view = v; S.accounts = false; S.sel = null; S.editingId = null; S.extendOnly = false; S.waitPop = null; S.settingsOpen = false; if (v === "msg") { if (!S.openRoom && !matchMedia("(orientation: portrait), (max-width: 760px)").matches) S.openRoom = "__admin"; watchRoom(S.openRoom === "__admin" ? myAdminRoomId() : S.openRoom); } render(); }
    else if (act === "month") { S.month = new Date(S.month.getFullYear(), S.month.getMonth() + Number(v), 1); watchMonth(); render(); }
    else if (act === "thisMonth") { S.month = firstOfMonth(new Date()); watchMonth(); render(); }
    else if (act === "goRes") {
      // 내 예약으로 바로 가기: 살아있는 예약이면 그 날짜·그 시각으로, 아니면 안내만
      const r = S.myLive.get(v) || S.dayRes.find(x => x.id === v) || S.waitLive.get(v);
      if (!r) { toast("예약을 찾을 수 없어요"); return; }
      const st = r.status;
      if (["cancelled", "rejected", "pushed", "expired", "done"].includes(st)) { toast(st === "pushed" ? "밀려난 예약이에요" : st === "rejected" ? "거절된 예약이에요" : "취소된 예약이에요"); return; }
      if (r.endMs <= Date.now()) { toast("이미 끝난 예약이에요"); return; }
      S.date = ymd(new Date(r.startMs)); S.view = "day"; S.sel = null; S.editingId = null; S.extendOnly = false; S.waitPop = null;
      S.focusMs = r.startMs; S.focusId = v; watchDay(); render();
    }
    else if (act === "openDay") { S.date = v; S.view = "day"; S.sel = null; S.editingId = null; S.extendOnly = false; S.selWaitingEnd = false; S.waitPop = null; S.anon = !!S.profile.anonResDefault; watchDay(); render(); }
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
      S.editOld = { printer: r.printer, startMs: r.startMs, endMs: r.endMs };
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
    // ---- 4단계 ----
    else if (act === "accounts") { S.accounts = true; render(); }
    else if (act === "exportOpen") { S.exportOpen = !S.exportOpen; render(); }
    else if (act === "expAll") { S.expMonths = S.expMonths?.size === 12 ? new Set() : new Set(Array.from({ length: 12 }, (_, i) => i + 1)); render(); }
    else if (act === "expMonth") { const m = Number(v); S.expMonths.has(m) ? S.expMonths.delete(m) : S.expMonths.add(m); render(); }
    else if (act === "expYear") { const y = Number(v); S.expYears.has(y) ? S.expYears.delete(y) : S.expYears.add(y); render(); }
    else if (act === "expYearAll") {
      const cy = new Date().getFullYear(), fy = Math.min(S.firstYear ?? cy, cy), all = []; for (let y = cy; y >= fy; y--) all.push(y);
      S.expYears = S.expYears.size === all.length ? new Set() : new Set(all); render();
    }
    else if (act === "expCol") { const c = EXP_COLS[Number(v)]; S.expCols.has(c) ? S.expCols.delete(c) : S.expCols.add(c); render(); }
    else if (act === "expCancel") { S.expCancelled = !S.expCancelled; render(); }
    else if (act === "expColAll") { S.expCols = S.expCols.size === EXP_COLS.length ? new Set() : new Set(EXP_COLS); render(); }
    else if (act === "accountsClose") { S.accounts = false; render(); }
    else if (act === "accTab") { S.accTab = v; render(); }
    else if (act === "delUser") { const u = (S.allUsers || []).find(x => x.uid === v); if (u && confirm(`${u.name} 계정을 삭제할까요? 되돌릴 수 없어요.`)) { await deleteDoc(doc(db, "users", v)); toast("삭제했어요"); } }
    else if (act === "noticeNew") { S.noticeEdit = "new"; render(); document.querySelector(".notice-card .scroll")?.scrollTo(0, 0); }
    else if (act === "noticeMenu") { S.noticeMenu = S.noticeMenu === v ? null : v; render(); return; }
    else if (act === "noticePin") { const n = (S.notices || []).find(x => x.id === v); S.noticeMenu = null; if (n) { await updateDoc(doc(db, "notices", v), { title: n.title, body: n.body, pinned: !n.pinned }); toast(n.pinned ? "고정을 풀었어요" : "맨 위에 고정했어요"); } }
    else if (act === "noticeEdit") { S.noticeEdit = v; S.noticeMenu = null; render(); }
    else if (act === "noticeCancel") { S.noticeEdit = null; render(); }
    else if (act === "noticeOpen") { S.noticeOpen = S.noticeOpen === v ? null : v; render(); }
    else if (act === "noticeDel") { S.noticeMenu = null; if (confirm("이 공지를 삭제할까요?")) { await deleteDoc(doc(db, "notices", v)); toast("삭제했어요"); } }
    else if (act === "rulesEdit") { S.rulesEdit = true; render(); }
    else if (act === "rulesCancel") { S.rulesEdit = false; render(); }
    else if (act === "neisSync") { render(); await syncNeis(false); render(); }
    // ---- 3단계 ----
    else if (act === "wait") await createWait();
    else if (act === "waitCancel") { if (confirm("이 대기를 취소할까요?")) await cancelWait(v); }
    else if (act === "waitPop") { S.waitPop = S.waitPop === v ? null : v; render(); }
    else if (act === "acceptOffer") await acceptOffer(v);
    else if (act === "extendReq") await requestExtend();
    else if (act === "collect") { await updateDoc(doc(db, "reservations", v), { collectedMs: Date.now() }); toast("회수 완료로 표시했어요"); }
    else if (act === "favor") await askFavor(v);
    else if (act === "dm") { const r = S.dayRes.find(x => x.id === v); if (r) await openRoomFor("res", r.id, r.display); }
    else if (act === "dmWait") { const w = S.dayWaits.find(x => x.id === v); if (w) await openRoomFor("wait", w.id, `${w.display} (대기자)`); }
    else if (act === "openRoom") {
      S.openRoom = v; S.roomMenu = false; S.pickTo = false; S.inqTo = null;
      if (v === "__admin") { watchRoom(myAdminRoomId()); try { const m = lastRead(); m.__admin = Date.now(); localStorage.setItem("lastRead", JSON.stringify(m)); } catch { } }
      else watchRoom(v);
      render();
    }
    else if (act === "pickTo") { const t = new Set(S.inqTo || ["teacher"]); t.has(v) ? t.delete(v) : t.add(v); S.inqTo = [...t]; render(); }
    else if (act === "pickToggle") { S.pickTo = !S.pickTo; S.roomMenu = false; render(); }
    else if (act === "saveTo") { if (!S.inqTo?.length) { toast("받는 사람을 골라주세요"); return; } await setAdminTo(S.inqTo); S.pickTo = false; toast("받는 사람을 바꿨어요"); render(); }
    else if (act === "inqAnon") { const cur = S.inqAnon ?? !!S.profile.anonDefault; if (cur && !confirm("실명으로 문의할까요? 관리자에게 이름이 보여요.")) return; S.inqAnon = !cur; render(); }
    else if (act === "openNotes") { S.openRoom = null; watchRoom(null); render(); }
    else if (act === "roomAnon") await toggleRoomAnon(v);
    else if (act === "msgMenu") { S.msgMenu = S.msgMenu === v ? null : v; render(); }
    else if (act === "msgDel") { if (confirm("이 메시지를 삭제할까요? 상대 화면에서도 사라져요.")) await deleteMsg(v); }
    else if (act === "roomMenu") { S.roomMenu = !S.roomMenu; render(); }
    else if (act === "roomMenuClose") { S.roomMenu = false; render(); }
    else if (act === "roomGoRes") { const r = S.myLive.get(v) || S.dayRes.find(x => x.id === v); S.roomMenu = false; if (r) { S.date = ymd(new Date(r.startMs)); S.view = "day"; watchDay(); } render(); }
    else if (act === "answer") await answerMsg(S.openRoom, v, el.dataset.a);
    else if (act === "meEdit") { S.meEdit = true; render(); }
    else if (act === "meEditCancel") { S.meEdit = false; render(); }
    else if (act === "meMonth") { S.meMonth = new Date(S.meMonth.getFullYear(), S.meMonth.getMonth() + Number(v), 1); render(); }
    else if (act === "meDay") { S.meDay = v; render(); }
    else if (act === "settings") { S.settingsOpen = !S.settingsOpen; render(); }
    else if (act === "anonDefault") await updateDoc(doc(db, "users", S.user.uid), { anonDefault: !S.profile.anonDefault });
    else if (act === "anonResDefault") await updateDoc(doc(db, "users", S.user.uid), { anonResDefault: !S.profile.anonResDefault });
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
    else if (act === "saClear") { const b = writeBatch(db); S.admin.studentAdmins.forEach(u => b.update(doc(db, "users", u.uid), { studentAdmin: false })); b.set(doc(db, "settings", "admins"), { saName: "", saNo: "" }, { merge: true }); await b.commit(); toast("기장 지정을 해제했어요"); }
  } catch (err) { console.error(err); toast(err.message || "문제가 생겼어요. 다시 시도해 주세요."); S.busy = false; render(); }
});

function onSlot(p, min) {
  if (S.extendOnly && S.sel) { if (p === S.sel.printer && min + SLOT > S.sel.start) { S.sel.end = min + SLOT; render(); } return; }
  if (!S.sel || S.sel.printer !== p || !S.selWaitingEnd) {
    if (min >= 1440) { toast("다음 날 칸은 끝나는 시각으로만 골라요. 먼저 오늘 칸에서 시작을 누르세요."); return; }
    if (min >= dayEndMin(S.date) + NIGHT_MARGIN) { toast(`밤샘 기준(${hm(dayEndMin(S.date) + NIGHT_MARGIN)}) 뒤에는 새로 시작할 수 없어요.`); return; }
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
      if (S.signupRole === "student") { prof.studentNo = data.studentNo.trim(); prof.noYear = schoolYear(); }
      else prof.approved = false;
      await setDoc(doc(db, "users", S.user.uid), prof);
      S.profile = (await getDoc(doc(db, "users", S.user.uid))).data();
      startListeners(); render();
    } else if (f.dataset.form === "day") {
      await saveDaySetting(data.date, data.type, data.type === "short" ? toMin(data.end) : null, (data.note || "").trim());
      f.reset();
    } else if (f.dataset.form === "place") {
      const at = S.admin.teachers.find(t => t.adminTeacher), sa0 = S.admin.studentAdmins[0];
      await setDoc(doc(db, "settings", "admins"), { teacherPlace: data.place.trim(), teacherName: at?.name || "", saName: sa0?.name || "", saNo: sa0?.studentNo || "" }, { merge: true }); toast("저장했어요");
    } else if (f.dataset.form === "transfer") {
      const t = S.admin.teachers.find(x => x.uid === data.uid); if (!t) return;
      if (!confirm(`${t.name} 쌤에게 선생님 관리자 권한을 넘길까요? 지금 관리자 선생님은 일반 선생님이 돼요.`)) return;
      const b = writeBatch(db);
      S.admin.teachers.filter(x => x.adminTeacher).forEach(x => b.update(doc(db, "users", x.uid), { adminTeacher: false }));
      b.update(doc(db, "users", t.uid), { adminTeacher: true, approved: true });
      b.set(doc(db, "settings", "admins"), { teacherName: t.name }, { merge: true });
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
      b.set(doc(db, "settings", "admins"), { saName: u.name, saNo: u.studentNo }, { merge: true });
      await b.commit(); toast("기장을 지정했어요"); f.reset();
    } else if (f.dataset.form === "export") {
      await exportUsage(S.expYears, S.expMonths, S.expCols, !!S.expCancelled);
    } else if (f.dataset.form === "notice") {
      // 빈 칸이면 어디가 비었는지 바로 알려주기 (브라우저 기본 경고는 화면 밖에 떠서 안 보였음)
      if (!data.title.trim()) { toast("제목을 입력해 주세요"); f.elements.title.focus(); f.elements.title.classList.add("bad"); return; }
      if (!data.body.trim()) { toast("내용을 입력해 주세요"); f.elements.body.focus(); f.elements.body.classList.add("bad"); return; }
      const body = { title: data.title.trim(), body: data.body.trim(), pinned: !!data.pinned };
      if (S.noticeEdit && S.noticeEdit !== "new") await updateDoc(doc(db, "notices", S.noticeEdit), body);
      else await addDoc(collection(db, "notices"), { ...body, author: displayName(S.profile), createdMs: Date.now() });
      S.noticeEdit = null; toast("공지를 올렸어요"); render();
    } else if (f.dataset.form === "rules") {
      const items = data.items.split("\n").map(x => x.trim()).filter(Boolean).slice(0, 20);
      await setDoc(doc(db, "settings", "rules"), { items }); S.rulesEdit = false; toast("주의사항을 저장했어요"); render();
    } else if (f.dataset.form === "neis") {
      if (!S.profile.creator) return;
      await setDoc(doc(db, "settings", "school"), { neisKey: data.key.trim(), office: "", code: "" }, { merge: true });
      toast("저장했어요. 바로 불러올게요"); setTimeout(() => syncNeis(false), 500);
    } else if (f.dataset.form === "send") {
      const text = (data.text || "").trim(); if (!text || !S.openRoom) return;
      if (S.openRoom === "__admin") {
        const exist = myAdminRoomId();
        if (!exist) {
          const to = S.inqTo || ["teacher"]; if (!to.length) { toast("받는 사람을 골라주세요"); return; }
          f.reset(); await openAdminRoom(to, text, S.inqAnon ?? !!S.profile.anonDefault); watchRoom(myAdminRoomId()); return;
        }
        f.reset(); await sendMsg(exist, text); return;
      }
      f.reset(); await sendMsg(S.openRoom, text);
    } else if (f.dataset.form === "inquiry") {
      const to = [data.teacher && "teacher", data.sa && "sa"].filter(Boolean);
      if (!to.length) { toast("문의할 관리자를 골라주세요"); return; }
      await openAdminRoom(to, data.text.trim(), !!data.anon); S.view = "msg"; watchRoom(S.openRoom); render();
    } else if (f.dataset.form === "profile") {
      const upd = { name: data.name.trim() };
      if (S.profile.role === "student") { upd.studentNo = data.studentNo.trim(); if (upd.studentNo !== S.profile.studentNo) upd.noYear = schoolYear(); }
      await updateDoc(doc(db, "users", S.user.uid), upd);
      S.meEdit = false; toast("저장했어요"); render();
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
  await createReservation({ printer, startMs, endMs, anon: S.anon });
  S.busy = false; S.sel = null; S.selWaitingEnd = false;
  toast(chk.night ? "예약했어요. 선생님 승인을 기다려요." : "예약했어요");
  render();
}

// 새 예약 만들기 (예약창, 대기 차례 확정에서 같이 씀)
async function createReservation({ printer, startMs, endMs, anon }) {
  const days = daysSpanned(startMs, endMs);
  const real = displayName(S.profile);
  const resRef = doc(collection(db, "reservations"));
  const refs = lockRefs(printer, days);
  await runTransaction(db, async (tx) => {
    const locks = await Promise.all(refs.map(r => tx.get(r)));
    const items = locks.map(l => (l.exists() ? l.data().items || [] : []));
    if (items.some(list => list.some(it => it.s < endMs && it.e > startMs))) throw new Error("방금 다른 사람이 그 시간을 예약했어요.");
    tx.set(resRef, {
      printer, startMs, endMs, days, display: anon ? "익명" : real, anon,
      status: isNight(startMs, endMs) ? "pending" : "confirmed", vip: isVip(S.profile), createdAt: serverTimestamp()
    });
    tx.set(doc(db, "reservations", resRef.id, "private", "owner"), { uid: S.user.uid, realName: real });
    tx.set(doc(db, "users", S.user.uid, "myReservations", resRef.id), { printer, startMs, endMs, anon });
    refs.forEach((r, i) => tx.set(r, { items: [...items[i], { id: resRef.id, s: startMs, e: endMs }] }));
  });
  return resRef.id;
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
  if (!wasExtend && S.editOld) offerFreed(S.editOld.printer, S.editOld.startMs, S.editOld.endMs);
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
  const r = S.myLive.get(id) || S.dayRes.find(x => x.id === id);
  if (r) offerFreed(r.printer, Math.max(r.startMs, Date.now()), r.endMs);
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
  let removed = null;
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
    removed = { id, ...r };
  });
  toast("처리했어요");
  // 밀려난 사람은 그 시간대 대기 1번으로 자동 등록 (createdMs 0 = 맨 앞)
  if (status === "pushed" && removed) {
    const sMs = Math.max(removed.startMs, Math.ceil(Date.now() / (SLOT * MIN)) * SLOT * MIN);
    if (removed.endMs > sMs) {
      const wRef = doc(collection(db, "waits"));
      await setDoc(wRef, { printer: removed.printer, startMs: sMs, endMs: removed.endMs, days: daysSpanned(sMs, removed.endMs),
        display: removed.display, anon: !!removed.anon, status: "waiting", createdMs: 0, ownerRes: id });
      await addDoc(collection(db, "resNotes"), noteData(id, "밀려난 시간대에 대기 1번으로 자동 등록됐어요. 그 시간이 비면 가장 먼저 알려줄게요."));
    }
  } else if (removed && status !== "suspended") {
    offerFreed(removed.printer, Math.max(removed.startMs, Date.now()), removed.endMs);
  }
  return removed;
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
  const ws = await getDocs(query(collection(db, "waits"), where("printer", "==", p)));
  const wb = writeBatch(db); let wn = 0;
  ws.docs.filter(d => ["waiting", "offered"].includes(d.data().status)).forEach(d => { wb.update(d.ref, { status: "suspended", prevStatus: "waiting" }); wn++; });
  if (wn) await wb.commit();
  toast(`프린터${p}를 껐어요 (예약 ${targets.length}건, 대기 ${wn}건 중지)`);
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
  const ws = await getDocs(query(collection(db, "waits"), where("printer", "==", p)));
  const wb = writeBatch(db); let wn = 0;
  ws.docs.filter(d => d.data().status === "suspended" && d.data().endMs > Date.now()).forEach(d => { wb.update(d.ref, { status: "waiting" }); wn++; });
  if (wn) await wb.commit();
  toast(`프린터${p}를 켰어요 (예약 ${restored}건, 대기 ${wn}건 복구)`);
}

// 휴일·단축일 저장 + 기존 예약 정리
async function saveDaySetting(date, type, endMin, note, fromNeis = false) {
  if (!date) return;
  await setDoc(doc(db, "daySettings", date), type === "holiday" ? { type, note, ...(fromNeis ? { neis: true } : {}) } : { type, endMin, note });
  const found = await getDocs(query(collection(db, "reservations"), where("days", "array-contains", date)));
  const startsThatDay = found.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(r => ["confirmed", "pending"].includes(r.status) && ymd(new Date(r.startMs)) === date);
  let n = 0;
  if (type === "holiday") {
    for (const r of startsThatDay) { await adminRemove(r.id, "cancelled", `${dateLabel(date)}이 휴일(${note || "휴일"})로 지정되어 예약이 취소됐어요.`); n++; }
    if (!fromNeis) toast(`휴일로 지정했어요${n ? ` (예약 ${n}건 취소)` : ""}`);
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

/* ============ 익명 실명 확인 (선생님 관리자·제작자만) ============ */
// 익명 예약·대기·대화의 실명은 private 문서에만 있고, 규칙상 선생님 관리자·제작자만 읽을 수 있음
S.real = new Map(); const realPending = new Set();
function canSeeReal() { return isTeacherAdmin(S.profile); }
function realOf(kind, id) {   // kind: "res" | "wait" | "room"
  if (!canSeeReal()) return null;
  const key = kind + ":" + id;
  if (S.real.has(key)) return S.real.get(key);
  if (!realPending.has(key)) {
    realPending.add(key);
    (async () => {
      try {
        let name = "";
        if (kind === "room") {
          const a = await getDoc(doc(db, "rooms", id, "private", "a"));
          if (a.exists()) { const u = await getDoc(doc(db, "users", a.data().uid)); name = u.exists() ? displayName(u.data()) : "탈퇴한 사용자"; }
        } else {
          const o = await getDoc(doc(db, kind === "res" ? "reservations" : "waits", id, "private", "owner"));
          name = o.exists() ? o.data().realName : "";
        }
        S.real.set(key, name || "확인 불가"); render();
      } catch { S.real.set(key, "확인 불가"); }
    })();
  }
  return "…";
}
function anonLabel(display, anon, kind, id) {
  const base = esc(display);
  if (!anon || !canSeeReal()) return base;
  return `${base} <span class="real">${esc(realOf(kind, id))}</span>`;
}

/* ============ 3단계: 대기 ============ */
const OFFER_MIN = 15;   // 차례가 오면 15분 안에 확정
function overlaps(a, b) { return a.startMs < b.endMs && a.endMs > b.startMs; }
function waitersFor(r) {
  return S.dayWaits.filter(w => w.printer === r.printer && overlaps(w, r)).sort((a, b) => a.createdMs - b.createdMs);
}
function iAmWaiter(r) { return waitersFor(r).some(w => S.myWaits.has(w.id) || S.waitLive.has(w.id)); }
function canSeeWaitList(r) { return S.myRes.has(r.id) || isAdmin(S.profile) || iAmWaiter(r); }

async function createWait() {
  const { printer, start, end } = S.sel;
  const startMs = msOf(S.date, start), endMs = msOf(S.date, end);
  const ref = doc(collection(db, "waits"));
  const real = displayName(S.profile);
  const b = writeBatch(db);
  b.set(ref, { printer, startMs, endMs, days: daysSpanned(startMs, endMs), display: S.anon ? "익명" : real, anon: S.anon, status: "waiting", createdMs: Date.now() });
  b.set(doc(db, "waits", ref.id, "private", "owner"), { uid: S.user.uid, realName: real });
  b.set(doc(db, "users", S.user.uid, "myWaits", ref.id), { printer, startMs, endMs, anon: S.anon });
  await b.commit();
  S.sel = null; S.selWaitingEnd = false;
  toast("대기를 걸었어요. 그 시간이 비면 메시지로 알려줄게요.");
  render();
}
async function cancelWait(id) {
  const w = S.waitLive.get(id) || S.dayWaits.find(x => x.id === id);
  await updateDoc(doc(db, "waits", id), { status: "cancelled" });
  if (S.myWaits.has(id)) await deleteDoc(doc(db, "users", S.user.uid, "myWaits", id));
  if (w && w.status === "offered") offerFreed(w.printer, w.offerS, w.offerE);
  toast("대기를 취소했어요");
}
// [s, e] 안에서 잠금 목록과 안 겹치는 가장 이른 빈 구간
function freeGap(items, s, e) {
  const busy = items.filter(it => it.s < e && it.e > s).sort((a, b) => a.s - b.s);
  let cur = s;
  for (const it of busy) { if (it.s - cur >= SLOT * MIN) return [cur, it.s]; cur = Math.max(cur, it.e); }
  return e - cur >= SLOT * MIN ? [cur, e] : null;
}
// 시간이 비었을 때: 겹치는 대기자 중 먼저 건 사람에게 차례 알림
// (취소 시각이 대기 희망 시간대 끝 30분 전을 지났으면 그 대기자는 건너뜀)
async function offerFreed(printer, s, e) {
  try {
    const now = Date.now();
    if (e <= now) return;
    const snap = await getDocs(query(collection(db, "waits"), where("printer", "==", printer), where("status", "==", "waiting")));
    const cands = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(w => w.startMs < e && w.endMs > s && now <= w.endMs - 30 * MIN)
      .sort((a, b) => a.createdMs - b.createdMs);
    for (const w of cands) {
      const os = Math.max(s, w.startMs, Math.ceil(now / (SLOT * MIN)) * SLOT * MIN), oe = Math.min(e, w.endMs);
      if (oe - os < SLOT * MIN) continue;
      const ok = await runTransaction(db, async (tx) => {
        const wRef = doc(db, "waits", w.id);
        const ws = await tx.get(wRef);
        if (!ws.exists() || ws.data().status !== "waiting") return false;
        const days = daysSpanned(os, oe);
        const locks = await Promise.all(days.map(d => tx.get(doc(db, "locks", lockKey(printer, d)))));
        const items = locks.flatMap(l => (l.exists() ? l.data().items || [] : []));
        const gap = freeGap(items, os, oe);
        if (!gap) return false;
        tx.update(wRef, { status: "offered", offerS: gap[0], offerE: gap[1], offerExpiresMs: now + OFFER_MIN * MIN });
        const g0 = new Date(gap[0]), g1 = new Date(gap[1]);
        tx.set(noteRef(), noteData(w.id, `대기 차례가 왔어요! 프린터${printer} ${hm(g0.getHours() * 60 + g0.getMinutes())}–${hm(g1.getHours() * 60 + g1.getMinutes())}이 비었어요. ${OFFER_MIN}분 안에 확정해 주세요.`));
        return true;
      });
      if (ok) return;
    }
  } catch (err) { console.warn("대기 알림 실패", err); }
}
// 확정 안 하고 시간이 지나면 다음 대기자에게 (누가 화면을 열든 그 사람 화면에서 처리)
const expiring = new Set();
function expireOffers(list) {
  const now = Date.now();
  list.filter(w => w.status === "offered" && w.offerExpiresMs < now && !expiring.has(w.id)).forEach(async w => {
    expiring.add(w.id);
    try {
      await updateDoc(doc(db, "waits", w.id), { status: "expired" });
      await addDoc(collection(db, "resNotes"), noteData(w.id, "확정 시간이 지나서 대기 차례가 다음 사람에게 넘어갔어요."));
      offerFreed(w.printer, w.offerS, w.offerE);
    } catch (e) { /* 다른 사람이 먼저 처리함 */ }
  });
}
async function acceptOffer(id) {
  const w = S.waitLive.get(id); if (!w || w.status !== "offered") throw new Error("이미 지난 차례예요.");
  if (w.offerExpiresMs < Date.now()) throw new Error("확정 시간이 지났어요.");
  if (w.ownerRes) throw new Error("밀려난 대기는 시간표에서 직접 예약해 주세요. 지금 그 시간이 비어 있어요.");
  await createReservation({ printer: w.printer, startMs: w.offerS, endMs: w.offerE, anon: !!w.anon });
  await updateDoc(doc(db, "waits", id), { status: "done" });
  await deleteDoc(doc(db, "users", S.user.uid, "myWaits", id));
  toast("예약을 확정했어요");
}

/* ============ 3단계: 메시지 ============ */
// 방 종류: res(예약자에게) / wait(대기자에게) / admin(관리자 문의)
// A = 방을 만든 사람(users/{uid}/myRooms로 찾음), B = 그 예약·대기의 주인 또는 관리자
function lastRead() { try { return JSON.parse(localStorage.getItem("lastRead") || "{}"); } catch { return {}; } }
function setRead(id) { try { const m = lastRead(); m[id] = Date.now(); localStorage.setItem("lastRead", JSON.stringify(m)); } catch { } }
function roomAnonLocal(id) { try { const v = JSON.parse(localStorage.getItem("roomAnon") || "{}")[id]; return v ?? !!S.profile.anonDefault; } catch { return !!S.profile.anonDefault; } }
function setRoomAnonLocal(id, v) { try { const m = JSON.parse(localStorage.getItem("roomAnon") || "{}"); m[id] = v; localStorage.setItem("roomAnon", JSON.stringify(m)); } catch { } }
function allRooms() {
  const m = new Map(S.rooms);
  S.adminRooms.forEach(r => m.set(r.id, r));
  const mine = myAdminRoomId(); if (mine) m.delete(mine);
  return [...m.values()].sort((a, b) => (b.lastMs || 0) - (a.lastMs || 0));
}
// 내가 관리자에게 문의한 방 (한 사람당 하나, 자동 알림과 합쳐서 "관리자" 대화로 보여줌)
function myAdminRoomId() { for (const [id, r] of S.myRooms) if (r.kind === "admin") return id; return null; }
function adminUnread() {
  const lr = lastRead(), id = myAdminRoomId(), room = id && S.rooms.get(id);
  const notesNew = S.notes.some(n => !n.roomId && (n.createdMs || 0) > (lr.__admin || 0));
  const roomNew = room && room.lastMs && room.lastSide === "b" && room.lastMs > (lr.__admin || 0);
  return notesNew || roomNew;
}
function mySide(room) { return S.myRooms.has(room.id) ? "a" : "b"; }
function myRoomAnon(room) { return mySide(room) === "a" ? !!S.myRooms.get(room.id)?.anon : (room.kind === "admin" ? false : roomAnonLocal(room.id)); }
function roomTitle(room) { return mySide(room) === "a" ? room.bTitle : (room.aDisplay || "익명"); }
function roomTitleHtml(room) {
  if (mySide(room) === "b" && (room.aDisplay || "익명") === "익명" && canSeeReal()) return anonLabel("익명", true, "room", room.id);
  return esc(roomTitle(room));
}
function unreadCount() {
  const lr = lastRead();
  return allRooms().filter(r => r.lastMs && r.lastSide !== mySide(r) && r.lastMs > (lr[r.id] || 0)).length + (adminUnread() ? 1 : 0);
}
function myDisplay(anon) { return anon ? "익명" : displayName(S.profile); }

// 예약·대기 주인에게 대화 열기 (이미 내가 연 방이 있으면 그 방으로)
async function openRoomFor(kind, refId, bTitle, firstMsg) {
  for (const [id, r] of S.myRooms) if (r.kind === kind && r.refId === refId) { S.openRoom = id; S.view = "msg"; watchRoom(id); if (firstMsg) await sendMsg(id, firstMsg.text, firstMsg.type, firstMsg.data); render(); return id; }
  const anon = !!S.profile.anonDefault;
  const ref = doc(collection(db, "rooms"));
  const b = writeBatch(db);
  b.set(ref, { kind, refId, bTitle, aDisplay: myDisplay(anon), createdMs: Date.now(), lastMs: 0 });
  b.set(doc(db, "rooms", ref.id, "private", "a"), { uid: S.user.uid });
  b.set(doc(db, "users", S.user.uid, "myRooms", ref.id), { kind, refId, anon });
  b.set(noteRef(), { resId: refId, roomId: ref.id, text: "새 대화가 시작됐어요.", createdMs: Date.now(), createdAt: serverTimestamp() });
  await b.commit();
  S.myRooms.set(ref.id, { kind, refId, anon });
  S.openRoom = ref.id; S.view = "msg"; watchRoom(ref.id);
  if (firstMsg) await sendMsg(ref.id, firstMsg.text, firstMsg.type, firstMsg.data, anon);
  render(); return ref.id;
}
function adminTitle(to) {
  const names = [];
  if (to.includes("teacher")) names.push(S.adminInfo.teacherName ? `${S.adminInfo.teacherName} 쌤` : "선생님 관리자");
  if (to.includes("sa")) names.push(S.adminInfo.saName ? `기장 ${S.adminInfo.saName}` : "기장");
  return `관리자 문의 · ${names.join(", ")}`;
}
async function setAdminTo(to) {
  const id = myAdminRoomId(); if (!id) return;
  await updateDoc(doc(db, "rooms", id), { to, bTitle: adminTitle(to) });
  await updateDoc(doc(db, "users", S.user.uid, "myRooms", id), { to });
}
async function openAdminRoom(to, text, anon) {
  const exist = myAdminRoomId();
  if (exist) { await sendMsg(exist, text); return; }
  const names = [];
  if (to.includes("teacher")) names.push(S.adminInfo.teacherName ? `${S.adminInfo.teacherName} 쌤` : "선생님 관리자");
  if (to.includes("sa")) names.push(S.adminInfo.saName ? `기장 ${S.adminInfo.saName}` : "기장");
  const ref = doc(collection(db, "rooms"));
  const b = writeBatch(db);
  b.set(ref, { kind: "admin", to, bTitle: `관리자 문의 · ${names.join(", ")}`, aDisplay: myDisplay(anon), createdMs: Date.now(), lastMs: 0 });
  b.set(doc(db, "rooms", ref.id, "private", "a"), { uid: S.user.uid });
  b.set(doc(db, "users", S.user.uid, "myRooms", ref.id), { kind: "admin", to, anon });
  await b.commit();
  S.myRooms.set(ref.id, { kind: "admin", to, anon });
  await sendMsg(ref.id, text, "text", null, anon);
  render();
}
async function sendMsg(roomId, text, type = "text", data = null, anonOverride) {
  const room = S.rooms.get(roomId) || S.adminRooms.find(r => r.id === roomId) || { id: roomId, kind: S.myRooms.get(roomId)?.kind };
  const side = S.myRooms.has(roomId) ? "a" : "b";
  const anon = anonOverride ?? myRoomAnon(room);
  const ms = Date.now();
  const b = writeBatch(db);
  b.set(doc(collection(db, "rooms", roomId, "msgs")), { side, display: myDisplay(anon), anon, text, type, data: data || null, ms });
  b.update(doc(db, "rooms", roomId), { lastMs: ms, lastText: text.slice(0, 60), lastSide: side });
  await b.commit();
  setRead(roomId);
}
function watchRoom(id) {
  S.curRoomId = id;
  S.unsub.msgs && S.unsub.msgs();
  S.roomMsgs = [];
  if (!id) return;
  S.unsub.msgs = onSnapshot(query(collection(db, "rooms", id, "msgs"), orderBy("ms"), limit(300)), s => {
    S.roomMsgs = s.docs.map(d => ({ id: d.id, ...d.data() }));
    setRead(id); if (S.openRoom === "__admin") { try { const m = lastRead(); m.__admin = Date.now(); localStorage.setItem("lastRead", JSON.stringify(m)); } catch { } }
    applyAcceptedExtends(); render();
    const box = document.querySelector(".chat-body"); if (box) box.scrollTop = box.scrollHeight;
  }, () => toast("대화를 열 수 없어요"));
}
// 메시지 삭제: 메시지를 지우고, 방의 마지막 메시지(미리보기·안 읽음 기준)를 그 전 메시지로 되돌림
async function deleteMsg(msgId) {
  const roomId = S.openRoom === "__admin" ? myAdminRoomId() : S.openRoom;
  if (!roomId) return;
  const rest = S.roomMsgs.filter(m => m.id !== msgId);
  const last = rest[rest.length - 1];
  const b = writeBatch(db);
  b.delete(doc(db, "rooms", roomId, "msgs", msgId));
  b.update(doc(db, "rooms", roomId), last ? { lastMs: last.ms, lastText: last.text.slice(0, 60), lastSide: last.side } : { lastMs: 0, lastText: "", lastSide: "" });
  await b.commit();
  S.msgMenu = null; toast("메시지를 삭제했어요");
}
async function toggleRoomAnon(roomId) {
  const room = S.rooms.get(roomId) || S.adminRooms.find(r => r.id === roomId);
  const cur = myRoomAnon(room);
  if (cur && !confirm(`실명으로 바꿀까요?\n이 대화에서 상대에게 ${displayName(S.profile)}(으)로 보여요. 앞서 보낸 메시지는 익명으로 남아요.`)) return;
  if (mySide(room) === "a") {
    const b = writeBatch(db);
    b.update(doc(db, "users", S.user.uid, "myRooms", roomId), { anon: !cur });
    b.update(doc(db, "rooms", roomId), { aDisplay: myDisplay(!cur) });
    await b.commit();
  } else { setRoomAnonLocal(roomId, !cur); render(); }
}

/* ---------- 회수 부탁 / 연장 요청 ---------- */
function nextReservation(r) {
  return S.dayRes.filter(x => x.printer === r.printer && x.id !== r.id && x.startMs >= r.endMs - 1).sort((a, b) => a.startMs - b.startMs)[0];
}
async function askFavor(resId) {
  const r = S.dayRes.find(x => x.id === resId); const nx = r && nextReservation(r);
  if (!nx) { toast("뒤에 예약한 사람이 없어요"); return; }
  await openRoomFor("res", nx.id, nx.display, { text: `프린터${r.printer} 출력물이 ${hm(new Date(r.endMs).getHours() * 60 + new Date(r.endMs).getMinutes())}에 끝나는데 바로 회수하러 못 갈 것 같아요. 대신 떼서 옆에 놓아주실 수 있을까요?`, type: "favor" });
}
async function requestExtend() {
  const orig = S.dayRes.find(r => r.id === S.editingId);
  const newEnd = msOf(S.date, S.sel.end);
  const nx = orig && nextReservation(orig);
  if (!nx || newEnd <= nx.startMs) return;
  if (newEnd >= nx.endMs) { toast("뒤 예약을 전부 덮는 연장은 요청할 수 없어요"); return; }
  const blockers = S.dayRes.filter(x => x.printer === orig.printer && x.id !== orig.id && x.id !== nx.id && x.startMs < newEnd && x.endMs > orig.endMs);
  if (blockers.length) { toast("뒤 예약 하나와만 겹칠 때 요청할 수 있어요"); return; }
  const e = new Date(newEnd), ns = new Date(nx.startMs);
  await openRoomFor("res", nx.id, nx.display, { text: `제 출력이 늦어져서 ${hm(e.getHours() * 60 + e.getMinutes())}까지 연장하고 싶어요. 수락해 주시면 ${hm(ns.getHours() * 60 + ns.getMinutes())} 시작이 ${hm(e.getHours() * 60 + e.getMinutes())} 시작으로 바뀌어요(끝나는 시각은 그대로). 괜찮을까요?`, type: "extend", data: { fromRes: orig.id, toRes: nx.id, newEnd } });
  S.editingId = null; S.extendOnly = false; S.sel = null;
}
// B가 답하기: favor(해줄게요/어려워요), extend(수락/거절)
async function answerMsg(roomId, msgId, value) {
  const m = S.roomMsgs.find(x => x.id === msgId); if (!m) return;
  if (m.type === "extend" && value === "yes") {
    // 내 예약(뒤 예약) 시작을 늦춤 → 요청한 사람 화면에서 연장이 자동으로 적용됨
    await shiftStart(m.data.toRes, m.data.newEnd);
  }
  const label = m.type === "extend" ? (value === "yes" ? "연장을 수락했어요. 제 시작 시각을 늦췄어요." : "죄송해요, 연장은 어려워요.") : (value === "yes" ? "네, 제가 떼서 놓아둘게요!" : "죄송해요, 저도 어려워요.");
  await sendMsg(roomId, label, "answer", { ref: msgId, value });
}
async function shiftStart(resId, newStart) {
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "reservations", resId);
    const sn = await tx.get(ref);
    if (!sn.exists() || !["confirmed", "pending"].includes(sn.data().status)) throw new Error("예약이 이미 없어요.");
    const r = sn.data();
    if (r.startMs <= Date.now()) throw new Error("이미 시작한 예약이라 바꿀 수 없어요.");
    if (newStart >= r.endMs) throw new Error("그렇게 늦추면 예약이 없어져요.");
    const days = daysSpanned(newStart, r.endMs);
    const keys = [...new Set([...r.days, ...days])].map(d => lockKey(r.printer, d));
    const locks = await Promise.all(keys.map(k => tx.get(doc(db, "locks", k))));
    tx.update(ref, { startMs: newStart, days, updatedAt: serverTimestamp() });
    tx.set(doc(db, "users", S.user.uid, "myReservations", resId), { printer: r.printer, startMs: newStart, endMs: r.endMs, anon: !!r.anon });
    keys.forEach((k, i) => {
      const items = (locks[i].exists() ? locks[i].data().items || [] : []).filter(it => it.id !== resId);
      if (days.map(d => lockKey(r.printer, d)).includes(k)) items.push({ id: resId, s: newStart, e: r.endMs });
      tx.set(doc(db, "locks", k), { items });
    });
  });
}
// 내가 보낸 연장 요청이 수락되면 내 예약 끝 시각을 늘림 (한 번만)
async function applyAcceptedExtends() {
  for (const m of S.roomMsgs) {
    if (m.type !== "extend" || !S.myRes.has(m.data?.fromRes)) continue;
    const ans = S.roomMsgs.find(x => x.type === "answer" && x.data?.ref === m.id);
    if (!ans || ans.data.value !== "yes") continue;
    const key = "ext_" + m.id; try { if (localStorage.getItem(key)) continue; localStorage.setItem(key, "1"); } catch { }
    try {
      await runTransaction(db, async (tx) => {
        const ref = doc(db, "reservations", m.data.fromRes);
        const sn = await tx.get(ref); if (!sn.exists()) return;
        const r = sn.data(); if (r.endMs >= m.data.newEnd) return;
        const days = daysSpanned(r.startMs, m.data.newEnd);
        const keys = [...new Set([...r.days, ...days])].map(d => lockKey(r.printer, d));
        const locks = await Promise.all(keys.map(k => tx.get(doc(db, "locks", k))));
        const all = locks.flatMap(l => (l.exists() ? l.data().items || [] : [])).filter(it => it.id !== m.data.fromRes);
        if (all.some(it => it.s < m.data.newEnd && it.e > r.endMs)) throw new Error("연장할 시간이 아직 비어 있지 않아요.");
        tx.update(ref, { endMs: m.data.newEnd, days, status: isNight(r.startMs, m.data.newEnd) ? "pending" : r.status, updatedAt: serverTimestamp() });
        tx.set(doc(db, "users", S.user.uid, "myReservations", m.data.fromRes), { printer: r.printer, startMs: r.startMs, endMs: m.data.newEnd, anon: !!r.anon });
        keys.forEach((k, i) => {
          const items = (locks[i].exists() ? locks[i].data().items || [] : []).filter(it => it.id !== m.data.fromRes);
          if (days.map(d => lockKey(r.printer, d)).includes(k)) items.push({ id: m.data.fromRes, s: r.startMs, e: m.data.newEnd });
          tx.set(doc(db, "locks", k), { items });
        });
      });
      toast("연장이 수락돼서 예약을 늘렸어요");
    } catch (err) { try { localStorage.removeItem(key); } catch { } toast(err.message); }
  }
}

// 1분마다 지금 선/지난 칸 갱신
setInterval(() => { if (S.view === "day" && !document.activeElement?.matches("input")) render(); }, 60000);
