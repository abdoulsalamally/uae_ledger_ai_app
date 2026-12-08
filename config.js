'use strict';
/** Settings read from the environment each time they are used, so they can be changed without code edits. */
const int = (name, def) => { const n = parseInt(process.env[name], 10); return Number.isFinite(n) && n >= 0 ? n : def; };
module.exports = {
  guestTtlDays: () => int('GUEST_TTL_DAYS', 7),
  userSessionDays: () => int('USER_SESSION_DAYS', 30),
  guestDailyLines: () => int('GUEST_DAILY_LINES', 150),
  userDailyLines: () => int('USER_DAILY_LINES', 500),
  globalDailyLines: () => int('GLOBAL_DAILY_LINES', 5000),
  maxRowsPerUpload: () => int('MAX_ROWS', 300),
  uploadsPerHourPerIp: () => int('UPLOADS_PER_HOUR_PER_IP', 12),
  guestsPerHourPerIp: () => int('GUESTS_PER_HOUR_PER_IP', 20),
  loginAttemptsPer15Min: () => int('LOGIN_ATTEMPTS_PER_15_MIN', 10),
  signupsPerHourPerIp: () => int('SIGNUPS_PER_HOUR_PER_IP', 10),
  apiPerMinutePerIp: () => int('API_PER_MINUTE_PER_IP', 240),
  modelWakesPerHourPerIp: () => int('MODEL_WAKES_PER_HOUR_PER_IP', 6),
  modelWakesPerDay: () => int('MODEL_WAKES_PER_DAY', 30),
};
