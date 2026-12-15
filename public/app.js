// CoinMiner Telegram Mini App client.
// The server is authoritative for all balances, rates and session timers.
import { formatCoins, roundCoins, accruedForSession } from '/shared/game.js';

const $ = (id) => document.getElementById(id);

const PREVIEW_KEY = 'coinminer.previewId';
const VIEWS = ['view-loading', 'view-gate', 'view-error', 'view-main'];

let config = null;
let state = null;
let board = { leaders: [], me: { rank: null, totalUsers: null } };
let telegramInitData = '';
let telegramApp = null;
let serverOffset = 0;
let busy = { start: false, claim: false, upgrade: false };
let toastTimer = null;
let started = false;
let timersStarted = false;

/* ---------------------------- helpers ---------------------------- */

class ApiError extends Error {
  constructor(status, code, message, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

function getPreviewId() {
  try {
    let id = localStorage.getItem(PREVIEW_KEY);
    if (!/^[a-z0-9]{6,32}$/i.test(id || '')) {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(PREVIEW_KEY, id);
    }
    return id;
  } catch {
    return 'default';
  }
}

const previewId = getPreviewId();

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (config?.authMode === 'telegram') headers['X-Telegram-Init-Data'] = telegramInitData;
  else headers['X-Preview-Id'] = previewId;
  return headers;
}

async function api(path, { method = 'GET' } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: authHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      body: method === 'POST' ? '{}' : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Could not reach the server. Check your connection and try again.');
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const err = data?.error || {};
    throw new ApiError(
      response.status,
      err.code || 'HTTP_ERROR',
      err.message || `Request failed (${response.status}).`,
      data
    );
  }
  return data;
}

function formatAmount(value) {
  const v = roundCoins(value);
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  return `${minutes}m ${pad(seconds)}s`;
}

function haptic(type) {
  try {
    if (type === 'success') telegramApp?.HapticFeedback?.notificationOccurred?.('success');
    else if (type === 'error') telegramApp?.HapticFeedback?.notificationOccurred?.('error');
    else telegramApp?.HapticFeedback?.impactOccurred?.('light');
  } catch {
    /* haptics are optional */
  }
}

function toast(message, type = 'info') {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('toast-error', 'toast-success');
  if (type === 'error') el.classList.add('toast-error');
  if (type === 'success') el.classList.add('toast-success');
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), type === 'error' ? 4200 : 2800);
}

function showView(viewId) {
  for (const id of VIEWS) $(id).hidden = id !== viewId;
}

function anyBusy() {
  return busy.start || busy.claim || busy.upgrade;
}

/* ---------------------------- screens ---------------------------- */

function showTelegramGate(message) {
  showView('view-gate');
  $('gate-text').textContent =
    message ||
    'CoinMiner runs as a Telegram Mini App. Open it from your Telegram bot to sign in securely.';

  const username = config?.botUsername;
  const link = $('gate-bot-link');
  const hint = $('gate-bot-hint');
  if (username) {
    link.href = `https://t.me/${encodeURIComponent(username)}`;
    link.textContent = `Open @${username} in Telegram`;
    link.hidden = false;
    hint.hidden = true;
  } else {
    link.hidden = true;
    if (config?.authMode === 'telegram') {
      hint.textContent =
        'Telegram sign-in is required on this deployment. Bot username is not configured: set TELEGRAM_BOT_USERNAME in Settings so players can find the bot.';
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
  }
}

function showFatal(title, message) {
  showView('view-error');
  $('error-title').textContent = title;
  $('error-text').textContent = message || 'Please try again in a moment.';
}

function setupBanners() {
  const banner = $('mode-banner');
  const storageLabel = config?.storage === 'postgres' ? 'PostgreSQL' : 'Local storage';

  $('auth-badge').textContent = config?.authMode === 'telegram' ? 'Telegram verified' : 'Preview mode';
  $('auth-badge').className = config?.authMode === 'telegram' ? 'badge' : 'badge badge-muted';
  $('storage-badge').textContent =
    config?.storage === 'postgres' ? 'PostgreSQL' : 'Local preview storage';

  if (config?.authMode === 'preview') {
    banner.textContent =
      'Preview mode: Telegram sign-in is not configured, so you are playing with a demo account kept in this browser.';
    banner.hidden = false;
  } else if (config?.storage !== 'postgres') {
    banner.textContent =
      'Telegram sign-in is active. No database is connected, so progress uses temporary local storage and may reset after a redeploy.';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  // Storage badge is also set by renderProfile; keep the footer copy consistent.
  $('storage-badge').title = storageLabel;
}

/* ---------------------------- rendering ---------------------------- */

function renderProfile() {
  if (!state) return;
  const u = state.user;
  const name = (u.firstName || (u.username ? `@${u.username}` : `Miner ${String(u.telegramId).slice(-4)}`)).trim();
  $('user-name').textContent = name;
  $('user-handle').textContent = u.username ? `@${u.username}` : '';

  const img = $('avatar-img');
  const fallback = $('avatar-fallback');
  fallback.textContent = (name.replace(/^@/, '')[0] || 'M').toUpperCase();
  let safePhoto = null;
  if (u.photoUrl) {
    try {
      const parsed = new URL(u.photoUrl);
      if (parsed.protocol === 'https:') safePhoto = parsed.toString();
    } catch {
      safePhoto = null;
    }
  }
  if (safePhoto) {
    img.onerror = () => {
      img.hidden = true;
      fallback.hidden = false;
    };
    img.onload = () => {
      img.hidden = false;
      fallback.hidden = true;
    };
    img.alt = '';
    img.src = safePhoto;
  } else {
    img.hidden = true;
    fallback.hidden = false;
  }
}

function renderUpgrade() {
  const u = state.user;
  const btn = $('upgrade-btn');
  const hint = $('upgrade-hint');

  if (u.nextRatePerHour == null || u.upgradeCost == null) {
    btn.disabled = true;
    btn.textContent = 'Max level reached';
    hint.textContent = 'Your mining rig is fully upgraded. Enjoy the fastest mining rate.';
    return;
  }

  const afford = u.balance + 1e-9 >= u.upgradeCost;
  btn.disabled = busy.upgrade || !afford;
  btn.textContent = busy.upgrade
    ? 'Upgrading…'
    : `Upgrade rig · ${formatAmount(u.upgradeCost)} ◎`;
  hint.textContent = afford
    ? 'Level up to increase your coins per hour.'
    : `Need ${formatCoins(roundCoins(u.upgradeCost - u.balance))} more coins.`;
}

function renderBalance() {
  const u = state.user;
  $('balance-value').textContent = formatCoins(u.balance);
  $('rate-value').textContent = formatAmount(u.ratePerHour);
  $('level-value').textContent = String(u.level);
  $('max-level').textContent = String(u.maxLevel);
  $('current-rate').textContent = formatAmount(u.ratePerHour);
  $('next-rate').textContent = u.nextRatePerHour == null ? '—' : formatAmount(u.nextRatePerHour);
}

function renderRank() {
  const rank = board.me?.rank;
  $('rank-value').textContent = rank ? `#${rank}` : '—';
}

function currentSessionView() {
  if (!state?.session) return null;
  const s = state.session;
  const now = Date.now() + serverOffset;
  const elapsed = Math.max(0, Math.min(s.durationMs, now - s.startedAt));
  const remaining = Math.max(0, s.durationMs - elapsed);
  const accrued = accruedForSession(s.ratePerHour, elapsed, s.durationMs);
  return { elapsed, remaining, accrued, complete: remaining <= 0, progress: elapsed / s.durationMs };
}

function updateTicker() {
  if (!state) return;
  const rig = $('rig');
  const view = currentSessionView();

  if (!view) {
    rig.style.setProperty('--p', '0');
    rig.classList.remove('active', 'complete');
    $('accrued-value').textContent = formatCoins(0);
    $('timer-value').textContent = 'Ready to mine';
    return;
  }

  $('accrued-value').textContent = formatCoins(view.accrued);
  $('timer-value').textContent = view.complete
    ? 'Session complete'
    : `${formatRemaining(view.remaining)} left`;
  rig.style.setProperty('--p', String(view.progress));
  rig.classList.toggle('active', !view.complete);
  rig.classList.toggle('complete', view.complete);

  const claimBtn = $('claim-btn');
  claimBtn.textContent = busy.claim ? 'Claiming…' : `Claim ${formatCoins(view.accrued)}`;
  claimBtn.disabled = busy.claim || view.accrued <= 0;
  $('mine-note').textContent = view.complete
    ? 'Your 4-hour session is complete. Claim your coins to start a new session.'
    : 'Mining in progress — claim anytime to collect your coins.';
}

function render() {
  if (!state) return;
  renderProfile();
  renderBalance();
  renderUpgrade();
  renderRank();

  const active = Boolean(state.session);
  const startBtn = $('start-btn');
  startBtn.hidden = active;
  startBtn.disabled = busy.start;
  startBtn.textContent = busy.start ? 'Starting…' : 'Start mining';
  $('claim-btn').hidden = !active;

  if (!active) {
    $('mine-note').textContent = 'Sessions run up to 4 hours. Claim anytime to collect your coins.';
  }
  updateTicker();
}

function renderLeaderboard() {
  const list = $('leader-list');
  const empty = $('leader-empty');
  const mine = $('my-rank');

  list.replaceChildren(...board.leaders.map((entry) => {
    const li = document.createElement('li');
    li.className = 'leader-row';
    if (entry.rank <= 3) li.classList.add(`top-${entry.rank}`);
    if (entry.isMe) li.classList.add('is-me');

    const rank = document.createElement('span');
    rank.className = 'leader-rank';
    rank.textContent = entry.rank === 1 ? '🥇' : entry.rank === 2 ? '🥈' : entry.rank === 3 ? '🥉' : `#${entry.rank}`;

    const nameWrap = document.createElement('span');
    nameWrap.className = 'leader-name';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = entry.name + (entry.isMe ? ' (you)' : '');
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = entry.username ? `@${entry.username} · Lv ${entry.level}` : `Level ${entry.level} rig`;
    nameWrap.append(name, sub);

    const amount = document.createElement('span');
    amount.className = 'leader-amount';
    amount.textContent = `${formatCoins(entry.balance)} ◎`;

    li.append(rank, nameWrap, amount);
    return li;
  }));

  empty.hidden = board.leaders.length > 0;

  if (board.me?.rank) {
    const total = board.me.totalUsers ? ` of ${board.me.totalUsers}` : '';
    mine.textContent = `You are #${board.me.rank}${total} · ${formatCoins(board.me.balance)} coins · Level ${board.me.level} rig`;
    mine.hidden = false;
  } else {
    mine.hidden = true;
  }
}

/* ---------------------------- data flow ---------------------------- */

function applyState(next) {
  state = next;
  serverOffset = next.serverTime - Date.now();
  render();
}

async function refreshLeaderboard() {
  try {
    const data = await api('/api/leaderboard');
    board = {
      leaders: Array.isArray(data.leaders) ? data.leaders : [],
      me: data.me || { rank: null, totalUsers: null },
    };
    renderLeaderboard();
    renderRank();
  } catch (err) {
    if (err.status === 401 && config?.authMode === 'telegram') {
      showTelegramGate(err.message);
    }
    // Non-fatal: keep the current leaderboard visible.
  }
}

async function silentSync() {
  if (!state || anyBusy()) return;
  try {
    const { state: next } = await api('/api/me');
    if (!anyBusy()) {
      applyState(next);
      setupBanners();
    }
  } catch (err) {
    if (err.status === 401 && config?.authMode === 'telegram') {
      showTelegramGate(err.message);
    }
  }
}

function handleActionError(err) {
  haptic('error');
  if (err.status === 401 && config?.authMode === 'telegram') {
    showTelegramGate(err.message);
    return;
  }
  toast(err.message || 'Something went wrong. Please try again.', 'error');

  // Re-sync if the server says our local view is out of step.
  if (['MINING_IN_PROGRESS', 'CONFLICT', 'CLAIM_REQUIRED', 'NO_ACTIVE_SESSION'].includes(err.code)) {
    silentSync();
  }
}

async function runAction(key, fn) {
  if (busy[key]) return;
  busy[key] = true;
  render();
  try {
    await fn();
  } catch (err) {
    handleActionError(err);
  } finally {
    busy[key] = false;
    if (state) render();
  }
}

function onStart() {
  haptic('light');
  return runAction('start', async () => {
    const { state: next } = await api('/api/mining/start', { method: 'POST' });
    applyState(next);
    setupBanners();
    haptic('success');
    toast('Mining started — your rig is running!', 'success');
  });
}

function onClaim() {
  haptic('light');
  return runAction('claim', async () => {
    const { state: next, claimed } = await api('/api/mining/claim', { method: 'POST' });
    applyState(next);
    setupBanners();
    haptic('success');
    toast(`+${formatCoins(claimed)} coins claimed!`, 'success');
    refreshLeaderboard();
  });
}

function onUpgrade() {
  if (!state) return;
  haptic('light');
  return runAction('upgrade', async () => {
    const { state: next, level } = await api('/api/upgrade', { method: 'POST' });
    applyState(next);
    setupBanners();
    haptic('success');
    toast(`Mining rig upgraded to level ${level}!`, 'success');
  });
}

function startTimers() {
  if (timersStarted) return;
  timersStarted = true;

  setInterval(updateTicker, 250);
  setInterval(() => {
    if (!document.hidden && state) refreshLeaderboard();
  }, 15000);
  setInterval(() => {
    if (!document.hidden && state) silentSync();
  }, 30000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state) {
      silentSync();
      refreshLeaderboard();
    }
  });
}

/* ---------------------------- boot ---------------------------- */

async function loadInitial() {
  showView('view-loading');
  try {
    const { state: next } = await api('/api/me');
    applyState(next);
    setupBanners();
    showView('view-main');
    renderLeaderboard();
    render();
    refreshLeaderboard();
    startTimers();
  } catch (err) {
    if (err.status === 401 && config?.authMode === 'telegram') {
      showTelegramGate(err.message);
    } else {
      showFatal('Could not load your miner', err.message);
    }
  }
}

async function boot() {
  started = false;
  showView('view-loading');
  try {
    config = await api('/api/config');
  } catch (err) {
    showFatal('Could not load the app', err.message);
    return;
  }

  if (config.authMode === 'telegram') {
    telegramApp = window.Telegram?.WebApp || null;
    const raw = typeof telegramApp?.initData === 'string' ? telegramApp.initData : '';
    if (!raw) {
      showTelegramGate();
      return;
    }
    telegramInitData = raw;
    try {
      telegramApp.ready();
      telegramApp.expand();
      telegramApp.setHeaderColor?.('#0b1424');
      telegramApp.setBackgroundColor?.('#0b1424');
    } catch {
      /* Telegram chrome theming is optional */
    }
  }

  started = true;
  await loadInitial();
}

/* ---------------------------- wiring ---------------------------- */

function wireEvents() {
  $('start-btn').addEventListener('click', onStart);
  $('claim-btn').addEventListener('click', onClaim);
  $('upgrade-btn').addEventListener('click', onUpgrade);
  $('gate-retry').addEventListener('click', () => boot());
  $('error-retry').addEventListener('click', () => boot());

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      $('tab-leaderboard').hidden = tab.dataset.tab !== 'leaderboard';
      $('tab-how').hidden = tab.dataset.tab !== 'how';
    });
  });
}

wireEvents();
boot();
