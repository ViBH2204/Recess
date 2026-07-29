'use strict';

/*
 * Recess — client-only break reminders, up to 5 running at once.
 * No backend, no frameworks. Everything below is plain DOM + timers.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const STORAGE_KEY = 'recess.reminders';
const MAX_REMINDERS = 5;

const UNIT_TO_MS = { seconds: 1000, minutes: 60 * 1000, hours: 60 * 60 * 1000 };
const MIN_INTERVAL_MS = 5000; // guard against accidental notification spam
const TICK_MS = 250; // how often each card's countdown ring/text refreshes

const NOTIFICATION_TITLE = 'Break Reminder';
const NOTIFICATION_ICON = 'icon.svg';
const DEFAULT_MESSAGE = 'Time to stretch, hydrate, and rest your eyes.';
const DEFAULT_INTERVAL_VALUE = 20;
const DEFAULT_INTERVAL_UNIT = 'minutes';

const MINI_RING_RADIUS = 26;
const MINI_RING_CIRCUMFERENCE = 2 * Math.PI * MINI_RING_RADIUS;

// ---------------------------------------------------------------------------
// Page-level DOM references
// ---------------------------------------------------------------------------
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const reminderCountEl = document.getElementById('reminderCount');
const addReminderBtn = document.getElementById('addReminderBtn');
const permissionBanner = document.getElementById('permissionBanner');
const reminderListEl = document.getElementById('reminderList');
const emptyStateEl = document.getElementById('emptyState');
const cardTemplate = document.getElementById('reminderCardTemplate');

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let reminders = []; // array of reminder state objects (see createReminder)
let idCounter = 0;

function nextId() {
  idCounter += 1;
  return `r${Date.now()}-${idCounter}`;
}

function createReminder(data = {}) {
  return {
    id: data.id || nextId(),
    message: data.message ?? DEFAULT_MESSAGE,
    intervalValue: data.intervalValue ?? DEFAULT_INTERVAL_VALUE,
    intervalUnit: UNIT_TO_MS[data.intervalUnit] ? data.intervalUnit : DEFAULT_INTERVAL_UNIT,
    isRunning: false,
    nextFireTime: null, // absolute timestamp (ms) of the next notification
    intervalMs: null,
    timerHandle: null, // setInterval id
    els: null, // populated once the card is rendered
  };
}

// ---------------------------------------------------------------------------
// Persistence (localStorage)
// ---------------------------------------------------------------------------
function loadReminders() {
  const raw = localStorage.getItem(STORAGE_KEY);

  if (raw === null) {
    // First-ever visit: seed with one example reminder rather than a blank page.
    return [createReminder()];
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Respects an intentionally emptied list, but never restores more than the cap.
    return parsed.slice(0, MAX_REMINDERS).map((item) => createReminder(item));
  } catch (err) {
    console.warn('Could not read saved reminders:', err);
    return [];
  }
}

function persistReminders() {
  const toSave = reminders.map((r) => ({
    message: r.message,
    intervalValue: r.intervalValue,
    intervalUnit: r.intervalUnit,
  }));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
}

// ---------------------------------------------------------------------------
// Notification permission
// ---------------------------------------------------------------------------
function updatePermissionBanner() {
  const unsupported = !('Notification' in window);
  const denied = !unsupported && Notification.permission === 'denied';

  if (unsupported) {
    permissionBanner.hidden = false;
    permissionBanner.textContent = 'This browser does not support desktop notifications.';
  } else if (denied) {
    permissionBanner.hidden = false;
    permissionBanner.textContent =
      'Notifications are blocked for this site. Click the lock icon in your address bar, ' +
      'open Site settings, set Notifications to Allow, then reload this page.';
  } else {
    permissionBanner.hidden = true;
  }

  // Disable every card's Start/Test button when notifications can't fire at all.
  reminders.forEach((r) => {
    if (!r.els) return;
    r.els.startBtn.disabled = unsupported || denied || r.isRunning;
    r.els.testBtn.disabled = unsupported || denied;
  });
}

// Resolves true if permission is (or becomes) granted.
async function ensurePermission() {
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') {
    updatePermissionBanner();
    return false;
  }
  const result = await Notification.requestPermission();
  updatePermissionBanner();
  return result === 'granted';
}

function showNotification(body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    // eslint-disable-next-line no-new
    new Notification(NOTIFICATION_TITLE, { body, icon: NOTIFICATION_ICON });
  } catch (err) {
    // A handful of mobile browsers support the permission model but not the
    // Notification constructor itself — fail quietly rather than crash.
    console.warn('Unable to show notification:', err);
  }
}

// ---------------------------------------------------------------------------
// Formatting & ring helpers
// ---------------------------------------------------------------------------
function formatTime(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function setRingFraction(circleEl, fractionRemaining) {
  const clamped = Math.min(1, Math.max(0, fractionRemaining));
  circleEl.style.strokeDashoffset = `${MINI_RING_CIRCUMFERENCE * (1 - clamped)}`;
}

// ---------------------------------------------------------------------------
// Per-card validation
// ---------------------------------------------------------------------------
function validateReminder(reminder) {
  const { els } = reminder;
  let valid = true;
  els.messageError.textContent = '';
  els.intervalError.textContent = '';

  if (!els.messageInput.value.trim()) {
    els.messageError.textContent = 'Enter a message for this reminder.';
    valid = false;
  }

  const rawValue = Number(els.intervalValueInput.value);
  const unit = els.intervalUnitSelect.value;
  const unitMs = UNIT_TO_MS[unit];

  if (!Number.isFinite(rawValue) || rawValue <= 0) {
    els.intervalError.textContent = 'Enter an interval greater than 0.';
    valid = false;
  } else if (unitMs && rawValue * unitMs < MIN_INTERVAL_MS) {
    els.intervalError.textContent = 'Interval must be at least 5 seconds.';
    valid = false;
  }

  return valid;
}

// ---------------------------------------------------------------------------
// Start / stop / test / delete
// ---------------------------------------------------------------------------
function setCardRunningState(reminder, running) {
  reminder.isRunning = running;
  const { els } = reminder;

  els.statusDot.classList.toggle('is-running', running);
  els.statusText.textContent = running ? 'Running' : 'Stopped';

  els.stopBtn.disabled = !running;
  els.messageInput.disabled = running;
  els.intervalValueInput.disabled = running;
  els.intervalUnitSelect.disabled = running;

  updatePermissionBanner(); // also re-evaluates startBtn.disabled for every card
  updateGlobalStatus();
}

// Runs every TICK_MS for a running reminder. Uses an absolute target
// timestamp rather than decrementing a counter, so the countdown stays
// accurate even if the tab is briefly throttled in the background.
function tickReminder(reminder) {
  const remaining = reminder.nextFireTime - Date.now();

  if (remaining <= 0) {
    showNotification(reminder.message);
    reminder.nextFireTime += reminder.intervalMs;
    if (reminder.nextFireTime <= Date.now()) {
      reminder.nextFireTime = Date.now() + reminder.intervalMs;
    }
  }

  const remainingAfter = Math.max(0, reminder.nextFireTime - Date.now());
  reminder.els.miniTime.textContent = formatTime(remainingAfter);
  setRingFraction(reminder.els.miniProgress, remainingAfter / reminder.intervalMs);
}

async function startReminder(reminder) {
  if (!validateReminder(reminder)) return;

  const granted = await ensurePermission();
  if (!granted) return;

  const { els } = reminder;
  reminder.message = els.messageInput.value.trim();
  reminder.intervalValue = Number(els.intervalValueInput.value);
  reminder.intervalUnit = els.intervalUnitSelect.value;
  reminder.intervalMs = reminder.intervalValue * UNIT_TO_MS[reminder.intervalUnit];
  reminder.nextFireTime = Date.now() + reminder.intervalMs;

  persistReminders();
  setCardRunningState(reminder, true);
  els.miniTime.textContent = formatTime(reminder.intervalMs);
  setRingFraction(els.miniProgress, 1);

  clearInterval(reminder.timerHandle);
  reminder.timerHandle = setInterval(() => tickReminder(reminder), TICK_MS);
}

function stopReminder(reminder) {
  clearInterval(reminder.timerHandle);
  reminder.timerHandle = null;
  reminder.nextFireTime = null;
  reminder.intervalMs = null;

  setCardRunningState(reminder, false);
  reminder.els.miniTime.textContent = '--:--';
  setRingFraction(reminder.els.miniProgress, 0);
}

async function testReminder(reminder) {
  const granted = await ensurePermission();
  if (!granted) return;
  const message = reminder.els.messageInput.value.trim() || DEFAULT_MESSAGE;
  showNotification(message);
}

function deleteReminder(reminder) {
  if (reminder.isRunning) stopReminder(reminder);
  reminder.els.card.remove();
  reminders = reminders.filter((r) => r.id !== reminder.id);
  persistReminders();
  refreshToolbar();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderReminderCard(reminder) {
  const fragment = cardTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.reminder-card');

  const els = {
    card,
    messageInput: card.querySelector('.card-message'),
    messageError: card.querySelector('.card-message-error'),
    intervalValueInput: card.querySelector('.card-interval-value'),
    intervalUnitSelect: card.querySelector('.card-interval-unit'),
    intervalError: card.querySelector('.card-interval-error'),
    startBtn: card.querySelector('.card-start-btn'),
    stopBtn: card.querySelector('.card-stop-btn'),
    testBtn: card.querySelector('.card-test-btn'),
    deleteBtn: card.querySelector('.delete-btn'),
    statusDot: card.querySelector('.card-status-pill .status-dot'),
    statusText: card.querySelector('.card-status-text'),
    miniTime: card.querySelector('.mini-time'),
    miniProgress: card.querySelector('.mini-progress'),
  };

  els.messageInput.value = reminder.message;
  els.intervalValueInput.value = reminder.intervalValue;
  els.intervalUnitSelect.value = reminder.intervalUnit;

  reminder.els = els;

  els.startBtn.addEventListener('click', () => startReminder(reminder));
  els.stopBtn.addEventListener('click', () => stopReminder(reminder));
  els.testBtn.addEventListener('click', () => testReminder(reminder));
  els.deleteBtn.addEventListener('click', () => deleteReminder(reminder));

  // Persist edits made while the card is stopped (fields are disabled while running).
  [els.messageInput, els.intervalValueInput, els.intervalUnitSelect].forEach((el) => {
    el.addEventListener('change', () => {
      reminder.message = els.messageInput.value.trim();
      reminder.intervalValue = Number(els.intervalValueInput.value) || reminder.intervalValue;
      reminder.intervalUnit = els.intervalUnitSelect.value;
      persistReminders();
    });
  });

  reminderListEl.appendChild(fragment);
}

function updateGlobalStatus() {
  const activeCount = reminders.filter((r) => r.isRunning).length;
  statusDot.classList.toggle('is-running', activeCount > 0);
  statusText.textContent = activeCount === 0 ? 'All stopped' : `${activeCount} running`;
}

function refreshToolbar() {
  const atLimit = reminders.length >= MAX_REMINDERS;
  reminderCountEl.textContent = `${reminders.length} / ${MAX_REMINDERS} reminders`;
  addReminderBtn.disabled = atLimit;
  addReminderBtn.textContent = atLimit ? 'Limit reached (5/5)' : '+ Add Reminder';
  emptyStateEl.hidden = reminders.length !== 0;
  updateGlobalStatus();
}

function addReminder() {
  if (reminders.length >= MAX_REMINDERS) return;
  const reminder = createReminder();
  reminders.push(reminder);
  renderReminderCard(reminder);
  persistReminders();
  refreshToolbar();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
addReminderBtn.addEventListener('click', addReminder);

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
function init() {
  reminders = loadReminders();
  reminders.forEach(renderReminderCard);
  refreshToolbar();
  updatePermissionBanner();

  if ('Notification' in window && Notification.permission === 'default') {
    // Best-effort automatic request. Some browsers only honor this when it
    // follows a user gesture, in which case Start/Test trigger it instead.
    Notification.requestPermission().then(updatePermissionBanner);
  }
}

document.addEventListener('DOMContentLoaded', init);
