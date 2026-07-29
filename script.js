'use strict';

/*
 * Recess — a client-only break reminder.
 * No backend, no frameworks. Everything below is plain DOM + timers.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const STORAGE_KEYS = {
  message: 'recess.message',
  intervalValue: 'recess.intervalValue',
  intervalUnit: 'recess.intervalUnit',
};

const UNIT_TO_MS = { seconds: 1000, minutes: 60 * 1000, hours: 60 * 60 * 1000 };
const MIN_INTERVAL_MS = 5000; // guard against accidental notification spam
const TICK_MS = 250; // how often the countdown ring/text refresh

const NOTIFICATION_TITLE = 'Break Reminder';
const NOTIFICATION_ICON = 'icon.svg';
const DEFAULT_MESSAGE = 'Time to stretch, hydrate, and rest your eyes.';
const DEFAULT_INTERVAL_VALUE = '20';
const DEFAULT_INTERVAL_UNIT = 'minutes';

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------
const messageInput = document.getElementById('messageInput');
const intervalValueInput = document.getElementById('intervalValue');
const intervalUnitSelect = document.getElementById('intervalUnit');
const messageError = document.getElementById('messageError');
const intervalError = document.getElementById('intervalError');

const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const testBtn = document.getElementById('testBtn');

const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const countdownText = document.getElementById('countdownText');
const dialLabel = document.getElementById('dialLabel');
const ringProgress = document.getElementById('ringProgress');
const permissionBanner = document.getElementById('permissionBanner');

const RING_RADIUS = 90;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// ---------------------------------------------------------------------------
// Mutable state
// ---------------------------------------------------------------------------
let tickHandle = null; // setInterval id for the countdown loop
let nextFireTime = null; // timestamp (ms since epoch) of the next notification
let activeIntervalMs = null; // length of the active reminder interval, in ms
let isRunning = false;

// ---------------------------------------------------------------------------
// Persistence (localStorage)
// ---------------------------------------------------------------------------
function loadSettings() {
  const savedMessage = localStorage.getItem(STORAGE_KEYS.message);
  const savedValue = localStorage.getItem(STORAGE_KEYS.intervalValue);
  const savedUnit = localStorage.getItem(STORAGE_KEYS.intervalUnit);

  messageInput.value = savedMessage || DEFAULT_MESSAGE;
  intervalValueInput.value = savedValue || DEFAULT_INTERVAL_VALUE;
  intervalUnitSelect.value = savedUnit && UNIT_TO_MS[savedUnit] ? savedUnit : DEFAULT_INTERVAL_UNIT;
}

function saveSettings() {
  localStorage.setItem(STORAGE_KEYS.message, messageInput.value.trim());
  localStorage.setItem(STORAGE_KEYS.intervalValue, intervalValueInput.value);
  localStorage.setItem(STORAGE_KEYS.intervalUnit, intervalUnitSelect.value);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
function validateInputs() {
  let valid = true;
  messageError.textContent = '';
  intervalError.textContent = '';

  if (!messageInput.value.trim()) {
    messageError.textContent = 'Enter a message for your reminder.';
    valid = false;
  }

  const rawValue = Number(intervalValueInput.value);
  const unit = intervalUnitSelect.value;
  const unitMs = UNIT_TO_MS[unit];

  if (!Number.isFinite(rawValue) || rawValue <= 0) {
    intervalError.textContent = 'Enter an interval greater than 0.';
    valid = false;
  } else if (unitMs && rawValue * unitMs < MIN_INTERVAL_MS) {
    intervalError.textContent = 'Interval must be at least 5 seconds.';
    valid = false;
  }

  return valid;
}

// ---------------------------------------------------------------------------
// Notification permission
// ---------------------------------------------------------------------------
function updatePermissionBanner() {
  if (!('Notification' in window)) {
    permissionBanner.hidden = false;
    permissionBanner.textContent = 'This browser does not support desktop notifications.';
    startBtn.disabled = true;
    testBtn.disabled = true;
    return;
  }

  if (Notification.permission === 'denied') {
    permissionBanner.hidden = false;
    permissionBanner.textContent =
      'Notifications are blocked for this site. Click the lock icon in your address bar, ' +
      'open Site settings, set Notifications to Allow, then reload this page.';
    startBtn.disabled = true;
    testBtn.disabled = true;
    return;
  }

  permissionBanner.hidden = true;
  testBtn.disabled = false;
  startBtn.disabled = isRunning;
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

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------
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
// Countdown ring + timer text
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

function setRingFraction(fractionRemaining) {
  const clamped = Math.min(1, Math.max(0, fractionRemaining));
  const offset = RING_CIRCUMFERENCE * (1 - clamped);
  ringProgress.style.strokeDashoffset = `${offset}`;
}

// Runs every TICK_MS while a reminder is active. Uses an absolute target
// timestamp (nextFireTime) rather than decrementing a counter, so the
// countdown stays accurate even if the tab is briefly throttled.
function tick() {
  const remaining = nextFireTime - Date.now();

  if (remaining <= 0) {
    showNotification(messageInput.value.trim() || DEFAULT_MESSAGE);
    nextFireTime += activeIntervalMs;
    if (nextFireTime <= Date.now()) {
      nextFireTime = Date.now() + activeIntervalMs;
    }
  }

  const remainingAfter = Math.max(0, nextFireTime - Date.now());
  countdownText.textContent = formatTime(remainingAfter);
  setRingFraction(remainingAfter / activeIntervalMs);
}

// ---------------------------------------------------------------------------
// Run state (Running / Stopped)
// ---------------------------------------------------------------------------
function setRunningState(running) {
  isRunning = running;
  statusDot.classList.toggle('is-running', running);
  statusText.textContent = running ? 'Running' : 'Stopped';
  dialLabel.textContent = running ? 'until next break' : 'not running';

  stopBtn.disabled = !running;
  messageInput.disabled = running;
  intervalValueInput.disabled = running;
  intervalUnitSelect.disabled = running;

  updatePermissionBanner(); // also handles startBtn.disabled
}

async function startReminder() {
  if (!validateInputs()) return;

  const granted = await ensurePermission();
  if (!granted) return;

  saveSettings();

  const value = Number(intervalValueInput.value);
  const unit = intervalUnitSelect.value;
  activeIntervalMs = value * UNIT_TO_MS[unit];
  nextFireTime = Date.now() + activeIntervalMs;

  setRunningState(true);
  countdownText.textContent = formatTime(activeIntervalMs);
  setRingFraction(1);

  clearInterval(tickHandle);
  tickHandle = setInterval(tick, TICK_MS);
}

function stopReminder() {
  clearInterval(tickHandle);
  tickHandle = null;
  nextFireTime = null;
  activeIntervalMs = null;

  setRunningState(false);
  countdownText.textContent = '--:--';
  setRingFraction(0);
}

async function testNotification() {
  const granted = await ensurePermission();
  if (!granted) return;
  showNotification(messageInput.value.trim() || DEFAULT_MESSAGE);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
startBtn.addEventListener('click', startReminder);
stopBtn.addEventListener('click', stopReminder);
testBtn.addEventListener('click', testNotification);

// Persist settings as the user edits them (only while stopped — fields are
// disabled while running anyway).
[messageInput, intervalValueInput, intervalUnitSelect].forEach((el) => {
  el.addEventListener('change', () => {
    if (!isRunning) saveSettings();
  });
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
function init() {
  loadSettings();
  countdownText.textContent = '--:--';
  setRingFraction(0);
  setRunningState(false);

  if ('Notification' in window && Notification.permission === 'default') {
    // Best-effort automatic request. Some browsers only honor this when it
    // follows a user gesture, in which case Start/Test trigger it instead.
    Notification.requestPermission().then(updatePermissionBanner);
  } else {
    updatePermissionBanner();
  }
}

document.addEventListener('DOMContentLoaded', init);
