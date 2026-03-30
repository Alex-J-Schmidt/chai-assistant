const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");
const OpenAI = require("openai");
const { app } = require("electron");

dotenv.config();

function getBaseDataPath() {
  try {
    if (app && typeof app.getPath === "function") {
      return app.getPath("userData");
    }
  } catch (_err) {
    // fall back below
  }
  return process.cwd();
}

const DATA_DIR = path.join(getBaseDataPath(), "data");
const TOKENS_PATH = path.join(DATA_DIR, "google-tokens.json");
const ANALYSIS_PATH = path.join(DATA_DIR, "latest-analysis.json");
const SETTINGS_PATH = path.join(DATA_DIR, "settings.json");
const SUGGESTIONS_PATH = path.join(DATA_DIR, "calendar-suggestions.json");
const CALENDAR_EVENTS_PATH = path.join(DATA_DIR, "calendar-events.json");
const NOTIFICATIONS_PATH = path.join(DATA_DIR, "notifications.json");
const CALENDAR_ALERT_LOG_PATH = path.join(DATA_DIR, "calendar-alert-log.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const CALENDAR_ALERT_GRACE_MS = 5 * 60 * 1000;
const AUTO_CALENDAR_MIN_SCORE = 3;

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_err) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || "").trim())
    .filter(Boolean);
}

function normalizeIntegerArray(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const cleaned = value
    .map((item) => Number(item))
    .filter((num) => Number.isFinite(num) && num >= 0)
    .map((num) => Math.round(num))
    .filter((num) => {
      const key = String(num);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  cleaned.sort((a, b) => a - b);
  return cleaned;
}

function toPositiveInteger(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num);
}

function buildAlertLabelFromMinutes(minutesBefore) {
  const minutes = toPositiveInteger(minutesBefore, 0);

  if (minutes === 0) return "At event time";
  if (minutes % 10080 === 0) {
    const weeks = minutes / 10080;
    return `${weeks} week${weeks === 1 ? "" : "s"} before`;
  }
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} day${days === 1 ? "" : "s"} before`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"} before`;
  }

  return `${minutes} minute${minutes === 1 ? "" : "s"} before`;
}

function buildAfterLabelFromMinutes(minutesAfter) {
  const minutes = toPositiveInteger(minutesAfter, 0);

  if (minutes === 0) return "Immediately";
  if (minutes % 10080 === 0) {
    const weeks = minutes / 10080;
    return `${weeks} week${weeks === 1 ? "" : "s"} later`;
  }
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} day${days === 1 ? "" : "s"} later`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"} later`;
  }

  return `${minutes} minute${minutes === 1 ? "" : "s"} later`;
}

function normalizeAlertList(value) {
  if (!Array.isArray(value)) return [];

  const cleaned = value
    .map((item, index) => {
      const minutesBefore = toPositiveInteger(item?.minutes_before, -1);
      if (minutesBefore < 0) return null;

      return {
        id: String(item?.id || `alert_${index + 1}`),
        minutes_before: minutesBefore,
        label: String(item?.label || buildAlertLabelFromMinutes(minutesBefore)).trim(),
      };
    })
    .filter(Boolean);

  cleaned.sort((a, b) => b.minutes_before - a.minutes_before);
  return cleaned;
}

function getDefaultCalendarAlerts() {
  return [
    { id: "default_1", minutes_before: 10080, label: "1 week before" },
    { id: "default_2", minutes_before: 2880, label: "2 days before" },
    { id: "default_3", minutes_before: 1440, label: "1 day before" },
    { id: "default_4", minutes_before: 60, label: "1 hour before" },
  ];
}

function getDefaultEmailAlerts() {
  return {
    enabled: true,
    urgent_threshold: 4,
    unread_alerts: {
      enabled: true,
      intervals_minutes: [0, 60, 1440, 2880],
    },
    unreplied_alerts: {
      enabled: true,
      intervals_minutes: [10080],
    },
  };
}

function normalizeEmailAlerts(value) {
  const defaults = getDefaultEmailAlerts();
  const raw = value && typeof value === "object" ? value : {};

  const urgentThreshold = Number(raw.urgent_threshold) === 5 ? 5 : 4;

  return {
    enabled: raw.enabled !== false,
    urgent_threshold: urgentThreshold,
    unread_alerts: {
      enabled: raw.unread_alerts?.enabled !== false,
      intervals_minutes: normalizeIntegerArray(
        raw.unread_alerts?.intervals_minutes?.length
          ? raw.unread_alerts.intervals_minutes
          : defaults.unread_alerts.intervals_minutes
      ),
    },
    unreplied_alerts: {
      enabled: raw.unreplied_alerts?.enabled !== false,
      intervals_minutes: normalizeIntegerArray(
        raw.unreplied_alerts?.intervals_minutes?.length
          ? raw.unreplied_alerts.intervals_minutes
          : defaults.unreplied_alerts.intervals_minutes
      ),
    },
  };
}

function saveTokens(tokens) {
  writeJson(TOKENS_PATH, tokens);
}

function loadTokens() {
  return readJson(TOKENS_PATH, null);
}

function ensureGoogleAuth() {
  const tokens = loadTokens();

  if (!tokens) {
    throw new Error("Google is not connected yet. Connect Google first.");
  }

  oauth2Client.setCredentials(tokens);
  return oauth2Client;
}

function extractHeader(headers, name) {
  const header = (headers || []).find(
    (h) => String(h.name || "").toLowerCase() === name.toLowerCase()
  );
  return header ? header.value : "";
}

function loadPreviousAnalysis() {
  return readJson(ANALYSIS_PATH, []);
}

function saveAnalysis(items) {
  writeJson(ANALYSIS_PATH, items);
}

function loadSuggestions() {
  return readJson(SUGGESTIONS_PATH, []);
}

function saveSuggestions(suggestions) {
  writeJson(SUGGESTIONS_PATH, suggestions);
}

function loadCalendarEvents() {
  return readJson(CALENDAR_EVENTS_PATH, []);
}

function saveCalendarEvents(events) {
  writeJson(CALENDAR_EVENTS_PATH, events);
}

function loadNotifications() {
  return readJson(NOTIFICATIONS_PATH, {});
}

function saveNotifications(notifications) {
  writeJson(NOTIFICATIONS_PATH, notifications);
}

function loadCalendarAlertLog() {
  return readJson(CALENDAR_ALERT_LOG_PATH, {});
}

function saveCalendarAlertLog(log) {
  writeJson(CALENDAR_ALERT_LOG_PATH, log);
}

function loadSettings() {
  const raw = readJson(SETTINGS_PATH, null);

  if (!raw) {
    return {
      display_name: "User",
      timezone: "America/Toronto",
      important_contacts: [],
      vip_contacts: [],
      priority_keywords: [],
      deprioritized_keywords: [],
      category_weights: {},
      temporary_priorities: [],
      notification_threshold: 4,
      default_sort: "urgent",
      popup_notifications_enabled: true,
      audio_notifications_enabled: true,
      auto_add_due_date_events_enabled: true,
      calendar_alerts_enabled: true,
      calendar_alerts_apply_to_all_events: true,
      default_calendar_alerts: getDefaultCalendarAlerts(),
      email_alerts: getDefaultEmailAlerts(),
    };
  }

  return {
    display_name: String(raw.display_name || "User").trim(),
    timezone: String(raw.timezone || "America/Toronto").trim(),
    important_contacts: normalizeStringArray(raw.important_contacts),
    vip_contacts: normalizeStringArray(raw.vip_contacts),
    priority_keywords: normalizeStringArray(raw.priority_keywords),
    deprioritized_keywords: normalizeStringArray(raw.deprioritized_keywords),
    category_weights: raw.category_weights || {},
    temporary_priorities: Array.isArray(raw.temporary_priorities)
      ? raw.temporary_priorities
      : [],
    notification_threshold: Number(raw.notification_threshold || 4),
    default_sort: raw.default_sort === "recent" ? "recent" : "urgent",
    popup_notifications_enabled: raw.popup_notifications_enabled !== false,
    audio_notifications_enabled: raw.audio_notifications_enabled !== false,
    auto_add_due_date_events_enabled: raw.auto_add_due_date_events_enabled !== false,
    calendar_alerts_enabled: raw.calendar_alerts_enabled !== false,
    calendar_alerts_apply_to_all_events: raw.calendar_alerts_apply_to_all_events !== false,
    default_calendar_alerts: normalizeAlertList(
      raw.default_calendar_alerts?.length ? raw.default_calendar_alerts : getDefaultCalendarAlerts()
    ),
    email_alerts: normalizeEmailAlerts(raw.email_alerts),
  };
}

function saveSettings(settings) {
  const normalized = {
    display_name: String(settings.display_name || "User").trim(),
    timezone: String(settings.timezone || "America/Toronto").trim(),
    important_contacts: normalizeStringArray(settings.important_contacts),
    vip_contacts: normalizeStringArray(settings.vip_contacts),
    priority_keywords: normalizeStringArray(settings.priority_keywords),
    deprioritized_keywords: normalizeStringArray(settings.deprioritized_keywords),
    category_weights: settings.category_weights || {},
    temporary_priorities: Array.isArray(settings.temporary_priorities)
      ? settings.temporary_priorities
      : [],
    notification_threshold: Number(settings.notification_threshold || 4),
    default_sort: settings.default_sort === "recent" ? "recent" : "urgent",
    popup_notifications_enabled: settings.popup_notifications_enabled !== false,
    audio_notifications_enabled: settings.audio_notifications_enabled !== false,
    auto_add_due_date_events_enabled: settings.auto_add_due_date_events_enabled !== false,
    calendar_alerts_enabled: settings.calendar_alerts_enabled !== false,
    calendar_alerts_apply_to_all_events: settings.calendar_alerts_apply_to_all_events !== false,
    default_calendar_alerts: normalizeAlertList(settings.default_calendar_alerts),
    email_alerts: normalizeEmailAlerts(settings.email_alerts),
  };

  writeJson(SETTINGS_PATH, normalized);
  return normalized;
}

function makeLowPriorityAnalysis() {
  return {
    importance_score: 1,
    important: false,
    reason: "Rule-based low-priority classification before AI.",
    summary: "Likely newsletter, promo, or bulk update.",
    needs_action: false,
    due_date: null,
    suggested_time: null,
    suggestion_type: "general",
    should_suggest_calendar: false,
    calendar_label: "",
    task_type: null,
    recurrence: null,
  };
}

function makeSkippedAnalysis() {
  return {
    importance_score: 0,
    important: false,
    reason: "Skipped this sync to control API cost.",
    summary: "Not analyzed yet.",
    needs_action: false,
    due_date: null,
    suggested_time: null,
    suggestion_type: "general",
    should_suggest_calendar: false,
    calendar_label: "",
    task_type: null,
    recurrence: null,
  };
}

function startOfDay(value) {
  const date = new Date(value || Date.now());
  date.setHours(0, 0, 0, 0);
  return date;
}

function endOfDay(value) {
  const date = new Date(value || Date.now());
  date.setHours(23, 59, 59, 999);
  return date;
}

function formatDateYMD(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date, amount) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + amount);
  return copy;
}

function parseDateReference(referenceDate) {
  if (!referenceDate) return new Date();
  const parsed = new Date(referenceDate);
  if (Number.isNaN(parsed.getTime())) return new Date();
  return parsed;
}

function normalizeRecurringRule(value) {
  if (!value) return null;

  if (typeof value === "string") {
    const lower = value.toLowerCase().trim();

    if (lower === "weekly") return { frequency: "weekly", interval: 1 };
    if (lower === "biweekly" || lower === "every other week") {
      return { frequency: "weekly", interval: 2 };
    }
    if (lower === "every 4 weeks" || lower === "every four weeks") {
      return { frequency: "weekly", interval: 4 };
    }
    if (lower === "monthly") return { frequency: "monthly", interval: 1 };
    return null;
  }

  if (typeof value === "object") {
    const frequency = String(value.frequency || "").toLowerCase().trim();
    const interval = Math.max(1, toPositiveInteger(value.interval, 1));

    if (frequency === "weekly" || frequency === "monthly") {
      return { frequency, interval };
    }
  }

  return null;
}

function detectRecurringRule(text) {
  const value = String(text || "").toLowerCase();

  if (value.includes("every other week") || value.includes("biweekly") || value.includes("bi-weekly")) {
    return { frequency: "weekly", interval: 2 };
  }

  if (value.includes("every 4 weeks") || value.includes("every four weeks")) {
    return { frequency: "weekly", interval: 4 };
  }

  if (value.includes("every week") || value.includes("weekly")) {
    return { frequency: "weekly", interval: 1 };
  }

  if (value.includes("every month") || value.includes("monthly")) {
    return { frequency: "monthly", interval: 1 };
  }

  return null;
}

function normalizeTaskType(value, suggestionType = "general") {
  const lower = String(value || "").toLowerCase().trim();

  if (lower === "completable" || lower === "non-completable") {
    return lower;
  }

  if (suggestionType === "meeting") {
    return "non-completable";
  }

  if (suggestionType === "task" || suggestionType === "follow-up") {
    return "completable";
  }

  return "completable";
}

function extractDateFromText(text, referenceDate = null) {
  const value = String(text || "");
  const lower = value.toLowerCase();
  const reference = parseDateReference(referenceDate);

  const isoMatch = value.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  const numericMatch = value.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (numericMatch) {
    let month = Number(numericMatch[1]);
    let day = Number(numericMatch[2]);
    let year = numericMatch[3] ? Number(numericMatch[3]) : reference.getFullYear();

    if (year < 100) year += 2000;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];

  for (let i = 0; i < monthNames.length; i++) {
    const month = monthNames[i];
    const rx = new RegExp(`\\b${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,\\s*(20\\d{2}))?\\b`, "i");
    const match = lower.match(rx);
    if (match) {
      const year = match[2] ? Number(match[2]) : reference.getFullYear();
      const day = String(Number(match[1])).padStart(2, "0");
      const monthNum = String(i + 1).padStart(2, "0");
      return `${year}-${monthNum}-${day}`;
    }
  }

  if (/\btoday\b/.test(lower)) {
    return formatDateYMD(reference);
  }

  if (/\btomorrow\b/.test(lower)) {
    return formatDateYMD(addDays(reference, 1));
  }

  const weekdays = [
    "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
  ];

  const getWeekdayDate = (weekdayIndex, mode = "next-closest") => {
    const base = startOfDay(reference);
    const currentDay = base.getDay();
    let delta = (weekdayIndex - currentDay + 7) % 7;

    if (mode === "next") {
      if (delta === 0) delta = 7;
      delta += 7;
    } else if (mode === "this") {
      if (delta < 0) delta += 7;
    } else {
      if (delta === 0) delta = 7;
    }

    return formatDateYMD(addDays(base, delta));
  };

  for (let i = 0; i < weekdays.length; i++) {
    const weekday = weekdays[i];

    if (new RegExp(`\\bnext\\s+${weekday}\\b`, "i").test(lower)) {
      return getWeekdayDate(i, "next");
    }

    if (new RegExp(`\\bthis\\s+${weekday}\\b`, "i").test(lower)) {
      return getWeekdayDate(i, "this");
    }
  }

  for (let i = 0; i < weekdays.length; i++) {
    const weekday = weekdays[i];
    if (new RegExp(`\\b${weekday}\\b`, "i").test(lower)) {
      return getWeekdayDate(i, "next-closest");
    }
  }

  const inDays = lower.match(/\bin\s+(\d+)\s+day/);
  if (inDays) {
    return formatDateYMD(addDays(reference, Number(inDays[1])));
  }

  const inWeeks = lower.match(/\bin\s+(\d+)\s+week/);
  if (inWeeks) {
    return formatDateYMD(addDays(reference, Number(inWeeks[1]) * 7));
  }

  return null;
}

function extractTimeFromText(text) {
  const value = String(text || "").toLowerCase();

  const ampmMatch = value.match(/\b(\d{1,2})(?::(\d{2}))?\s?(am|pm)\b/);
  if (ampmMatch) {
    let hour = Number(ampmMatch[1]);
    const minute = ampmMatch[2] ? Number(ampmMatch[2]) : 0;
    const meridiem = ampmMatch[3];

    if (meridiem === "pm" && hour !== 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;

    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  const hhmmMatch = value.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (hhmmMatch) {
    return `${String(Number(hhmmMatch[1])).padStart(2, "0")}:${hhmmMatch[2]}`;
  }

  return null;
}

function isPassiveInformationalEmail(email, analysis = null) {
  const text = `${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`.toLowerCase();

  const passivePhrases = [
    "your pay statement is available",
    "pay statement is available",
    "statement is available",
    "statement available",
    "your statement is available",
    "available for viewing",
    "available to view",
    "for your records",
    "this is an automated notification",
    "no action required",
    "your document is ready",
    "your statement has been posted",
    "new pay statement",
    "paystub",
    "pay stub",
  ];

  const actionPhrases = [
    "reply by",
    "register",
    "book your spot",
    "confirm attendance",
    "complete",
    "submit",
    "pay by",
    "deadline",
    "join us",
    "meeting",
    "zoom",
    "call",
    "appointment",
    "webinar",
  ];

  const isPassive = passivePhrases.some((phrase) => text.includes(phrase));
  const hasAction = actionPhrases.some((phrase) => text.includes(phrase));

  return isPassive && !hasAction;
}

function detectSuggestionType(email, analysis) {
  const text = `${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`.toLowerCase();

  if (isPassiveInformationalEmail(email, analysis)) {
    return "general";
  }

  if (
    text.includes("meeting") ||
    text.includes("calendar invite") ||
    text.includes("appointment") ||
    text.includes("schedule") ||
    text.includes("reschedule") ||
    text.includes("call at") ||
    text.includes("zoom") ||
    text.includes("google meet") ||
    text.includes("webinar") ||
    text.includes("see you there") ||
    text.includes("see you") ||
    text.includes("join us")
  ) {
    return "meeting";
  }

  if (
    text.includes("follow up") ||
    text.includes("follow-up") ||
    text.includes("remind") ||
    text.includes("check in") ||
    text.includes("reply by") ||
    text.includes("get back to")
  ) {
    return "follow-up";
  }

  if (
    text.includes("invoice") ||
    text.includes("payment due") ||
    text.includes("quote") ||
    text.includes("estimate") ||
    text.includes("deadline") ||
    text.includes("submit") ||
    text.includes("complete")
  ) {
    return "task";
  }

  return "general";
}

function cleanSubjectPrefix(text) {
  return String(text || "")
    .replace(/^\s*(re|fw|fwd)\s*:\s*/i, "")
    .replace(/\[[^\]]+\]\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function limitCalendarLabel(text, maxLength = 28) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;

  const shortened = clean.slice(0, maxLength).trim();
  const lastSpace = shortened.lastIndexOf(" ");
  if (lastSpace > 10) {
    return shortened.slice(0, lastSpace).trim();
  }

  return shortened;
}

function buildSmartCalendarLabel(email, analysis, suggestionType) {
  const subject = cleanSubjectPrefix(email.subject || "");
  const summary = String(analysis?.summary || "").trim();
  const combined = `${subject} ${summary}`.toLowerCase();

  const upperTokenMatch = `${subject} ${summary}`.match(/\b[A-Z0-9]{3,10}\b/g);
  const contextToken = upperTokenMatch?.find((token) => token.length >= 3) || "";

  if (combined.includes("register") || combined.includes("registration")) {
    if (contextToken) return limitCalendarLabel(`Register for ${contextToken}`);
    return limitCalendarLabel("Complete registration");
  }

  if (suggestionType === "meeting") {
    return limitCalendarLabel(subject || "Meeting");
  }

  if (suggestionType === "follow-up") {
    if (contextToken) return limitCalendarLabel(`Follow up: ${contextToken}`);
    return limitCalendarLabel(`Follow up${subject ? `: ${subject}` : ""}`);
  }

  if (suggestionType === "task") {
    if (combined.includes("invoice") || combined.includes("statement")) {
      return limitCalendarLabel("Review statement");
    }
    if (combined.includes("payment")) {
      return limitCalendarLabel("Payment due");
    }
    if (combined.includes("quote")) {
      return limitCalendarLabel("Review quote");
    }
    return limitCalendarLabel(subject || "Action item");
  }

  return limitCalendarLabel(subject || summary || "Calendar item");
}

function buildSuggestionTitle(email, analysis, suggestionType) {
  if (analysis?.calendar_label) {
    return limitCalendarLabel(analysis.calendar_label);
  }
  return buildSmartCalendarLabel(email, analysis, suggestionType);
}

function buildAutoCalendarTitle(email, analysis, suggestionType) {
  if (analysis?.calendar_label) {
    return limitCalendarLabel(analysis.calendar_label);
  }
  return buildSmartCalendarLabel(email, analysis, suggestionType);
}

function computeSuggestionConfidence(email, analysis, suggestionType) {
  let score = 0;
  const importance = Number(analysis?.importance_score || 1);
  const text = `${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`.toLowerCase();

  if (importance >= 4) score += 2;
  if (analysis?.due_date) score += 2;
  if (analysis?.needs_action) score += 1;
  if (suggestionType === "meeting") score += 2;
  if (extractTimeFromText(text)) score += 1;
  if (
    text.includes("tomorrow") ||
    text.includes("today") ||
    text.includes("friday") ||
    text.includes("monday") ||
    text.includes("tuesday") ||
    text.includes("wednesday") ||
    text.includes("thursday")
  ) {
    score += 1;
  }

  return Math.min(score, 5);
}

function shouldAutoCreateSuggestion(email, analysis) {
  const score = Number(analysis?.importance_score || 1);
  const suggestionType = detectSuggestionType(email, analysis);
  const text = `${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`.toLowerCase();

  if (score < AUTO_CALENDAR_MIN_SCORE) return false;
  if (isPassiveInformationalEmail(email, analysis)) return false;
  if (!analysis?.needs_action && !analysis?.due_date && suggestionType === "general") return false;

  if (
    suggestionType === "meeting" ||
    suggestionType === "follow-up" ||
    suggestionType === "task"
  ) {
    return true;
  }

  if (
    text.includes("reply by") ||
    text.includes("deadline") ||
    text.includes("appointment") ||
    text.includes("scheduled")
  ) {
    return true;
  }

  return false;
}

function looksLowPriority(email) {
  const settings = loadSettings();

  const from = String(email.from || "").toLowerCase();
  const subject = String(email.subject || "").toLowerCase();
  const snippet = String(email.snippet || "").toLowerCase();
  const text = `${from} ${subject} ${snippet}`;

  const vipContacts = normalizeStringArray(settings.vip_contacts).map((x) => x.toLowerCase());
  const importantContacts = normalizeStringArray(settings.important_contacts).map((x) => x.toLowerCase());
  const highPriorityKeywords = normalizeStringArray(settings.priority_keywords).map((x) => x.toLowerCase());
  const lowPriorityKeywords = normalizeStringArray(settings.deprioritized_keywords).map((x) => x.toLowerCase());

  const urgentKeywords = [
    "urgent",
    "asap",
    "deadline",
    "meeting",
    "schedule",
    "reschedule",
    "appointment",
    "quote request",
    "estimate request",
    "customer issue",
    "approval needed",
    "payment overdue",
    "invoice overdue",
  ];

  const lowPatterns = [
    "unsubscribe",
    "newsletter",
    "promotion",
    "promo",
    "webinar",
    "view in browser",
    "manage preferences",
    "marketing email",
    "weekly digest",
    "monthly digest",
  ];

  const lowSenders = [
    "no-reply",
    "noreply",
    "newsletter@",
    "marketing@",
    "updates@",
    "notifications@",
  ];

  if (from.includes("@crossheating.com")) return false;
  if (vipContacts.some((x) => from.includes(x))) return false;
  if (importantContacts.some((x) => from.includes(x))) return false;
  if (highPriorityKeywords.some((x) => text.includes(x))) return false;
  if (urgentKeywords.some((x) => text.includes(x))) return false;

  let score = 0;

  if (lowPriorityKeywords.some((x) => text.includes(x))) score += 2;
  if (lowPatterns.some((x) => text.includes(x))) score += 2;
  if (lowSenders.some((x) => from.includes(x))) score += 2;
  if (text.includes("opt out")) score += 1;

  return score >= 3;
}

async function analyzeEmailWithOpenAI(email) {
  const settings = loadSettings();

  const prompt = `
Return ONLY valid JSON.

Schema:
{
  "importance_score": 1,
  "important": false,
  "reason": "",
  "summary": "",
  "needs_action": false,
  "due_date": null,
  "suggested_time": null,
  "suggestion_type": "general",
  "should_suggest_calendar": false,
  "calendar_label": "",
  "task_type": null,
  "recurrence": null
}

Rules:
- importance_score must be integer 1 to 5
- due_date must be null or YYYY-MM-DD
- suggested_time must be null or HH:MM in 24-hour format
- suggestion_type must be one of: meeting, follow-up, task, general
- should_suggest_calendar must be true only if a calendar entry would genuinely help
- calendar_label must be a short action-focused label for calendar display, max 28 characters
- task_type must be null, completable, or non-completable
- meetings / webinars / scheduled calls / zoom sessions should normally be non-completable
- projects / tasks / deadlines / follow-ups should normally be completable
- passive informational notices with no action required (example: pay statement available) should be general and should not become completable tasks
- recurrence may be null or {"frequency":"weekly"|"monthly","interval":number}
- use sender, subject, snippet
- keep summary short
- VIP and priority keywords raise score
- deprioritized keywords lower score unless clearly urgent
- infer relative dates like "next Friday" using the email's Date header as reference
- if an email says "thank you for signing up" and mentions a future meeting date, that should usually create a calendar-worthy meeting

VIP contacts:
${(settings.vip_contacts || []).join(", ") || "None"}

Important contacts:
${(settings.important_contacts || []).join(", ") || "None"}

Priority keywords:
${(settings.priority_keywords || []).join(", ") || "None"}

Deprioritized keywords:
${(settings.deprioritized_keywords || []).join(", ") || "None"}

Email Date:
${email.date || ""}

Email:
From: ${email.from}
Subject: ${email.subject}
Snippet: ${email.snippet}
`;

  const response = await openai.responses.create({
    model: "gpt-4o-mini",
    input: prompt,
  });

  const text = String(response.output_text || "").trim();

  try {
    const parsed = JSON.parse(text);
    const combinedText = `${email.subject || ""} ${email.snippet || ""} ${parsed.summary || ""}`;
    const derivedSuggestionType = ["meeting", "follow-up", "task", "general"].includes(parsed.suggestion_type)
      ? parsed.suggestion_type
      : detectSuggestionType(email, parsed);

    const finalSuggestionType = isPassiveInformationalEmail(email, parsed) ? "general" : derivedSuggestionType;

    return {
      importance_score: Number(parsed.importance_score || 2),
      important: Boolean(parsed.important),
      reason: String(parsed.reason || ""),
      summary: String(parsed.summary || ""),
      needs_action: Boolean(parsed.needs_action) && !isPassiveInformationalEmail(email, parsed),
      due_date: parsed.due_date || extractDateFromText(combinedText, email.date) || null,
      suggested_time: parsed.suggested_time || extractTimeFromText(combinedText) || null,
      suggestion_type: finalSuggestionType,
      should_suggest_calendar: Boolean(parsed.should_suggest_calendar) && !isPassiveInformationalEmail(email, parsed),
      calendar_label: limitCalendarLabel(parsed.calendar_label || ""),
      task_type: isPassiveInformationalEmail(email, parsed)
        ? "non-completable"
        : normalizeTaskType(parsed.task_type, finalSuggestionType),
      recurrence: normalizeRecurringRule(parsed.recurrence) || detectRecurringRule(combinedText),
    };
  } catch (_err) {
    const combinedText = `${email.subject || ""} ${email.snippet || ""}`;
    const passive = isPassiveInformationalEmail(email, { summary: text || "" });
    const suggestionType = passive ? "general" : detectSuggestionType(email, { summary: text || "" });

    return {
      importance_score: 2,
      important: false,
      reason: "Could not parse model output.",
      summary: text || "No summary available.",
      needs_action: false,
      due_date: extractDateFromText(combinedText, email.date) || null,
      suggested_time: extractTimeFromText(combinedText) || null,
      suggestion_type: suggestionType,
      should_suggest_calendar: !passive && suggestionType !== "general",
      calendar_label: buildSmartCalendarLabel(email, {
        summary: text || "",
      }, suggestionType),
      task_type: passive ? "non-completable" : normalizeTaskType(null, suggestionType),
      recurrence: detectRecurringRule(combinedText),
    };
  }
}

function findExistingCalendarEventForEmail(gmailId, date) {
  const events = loadCalendarEvents();
  return events.find(
    (item) =>
      item.gmail_id === gmailId &&
      item.date === date &&
      item.status !== "deleted"
  );
}

function ensureEventShape(event) {
  const suggestionType = event.suggestion_type || (
    event.type === "meeting" ? "meeting" :
    event.type === "follow-up" ? "follow-up" :
    event.type === "task" ? "task" :
    event.type === "suggestion-approved" ? "task" :
    "general"
  );

  return {
    ...event,
    suggestion_type: suggestionType,
    task_type: normalizeTaskType(event.task_type, suggestionType),
    recurrence: normalizeRecurringRule(event.recurrence),
    completed_occurrences: Array.isArray(event.completed_occurrences) ? event.completed_occurrences : [],
    deleted_occurrences: Array.isArray(event.deleted_occurrences) ? event.deleted_occurrences : [],
    completed: event.completed === true,
    completed_at: event.completed_at || null,
  };
}

function maybeCreateAutoDueDateCalendarEvent(email, analysis) {
  const settings = loadSettings();
  const score = Number(analysis?.importance_score || 1);

  if (settings.auto_add_due_date_events_enabled === false) {
    return null;
  }

  if (score < AUTO_CALENDAR_MIN_SCORE) {
    return null;
  }

  if (isPassiveInformationalEmail(email, analysis)) {
    return null;
  }

  const suggestionType =
    analysis?.suggestion_type || detectSuggestionType(email, analysis);

  const derivedDate =
    analysis?.due_date ||
    extractDateFromText(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`, email.date);

  const derivedTime =
    analysis?.suggested_time ||
    extractTimeFromText(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`);

  if (!derivedDate) return null;

  const existing = findExistingCalendarEventForEmail(email.gmail_id, derivedDate);
  if (existing) return existing;

  const confidence = computeSuggestionConfidence(
    email,
    { ...analysis, due_date: derivedDate },
    suggestionType
  );

  const events = loadCalendarEvents();

  const event = {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    source: "chai",
    gmail_id: email.gmail_id || "",
    title: buildAutoCalendarTitle(email, analysis, suggestionType),
    description: analysis?.summary || email.snippet || "",
    date: derivedDate,
    time: derivedTime || null,
    type: "email-due-date",
    suggestion_type: suggestionType,
    task_type: normalizeTaskType(analysis?.task_type, suggestionType),
    recurrence: normalizeRecurringRule(analysis?.recurrence) || detectRecurringRule(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`),
    completed_occurrences: [],
    deleted_occurrences: [],
    completed: false,
    completed_at: null,
    status: "active",
    google_event_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    confidence,
    source_reason: analysis?.reason || "Auto-added from email due date.",
    use_custom_alerts: false,
    custom_alerts: [],
  };

  events.push(event);
  saveCalendarEvents(events);
  return event;
}

function maybeCreateSuggestionFromAnalysis(email, analysis) {
  const score = Number(analysis?.importance_score || 1);

  if (score < AUTO_CALENDAR_MIN_SCORE) {
    return null;
  }

  if (isPassiveInformationalEmail(email, analysis)) {
    return null;
  }

  const suggestionType =
    analysis?.suggestion_type || detectSuggestionType(email, analysis);

  const derivedDate =
    analysis?.due_date ||
    extractDateFromText(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`, email.date);

  const derivedTime =
    analysis?.suggested_time ||
    extractTimeFromText(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`);

  const recurrence =
    normalizeRecurringRule(analysis?.recurrence) ||
    detectRecurringRule(`${email.subject || ""} ${email.snippet || ""} ${analysis?.summary || ""}`);

  const taskType =
    normalizeTaskType(analysis?.task_type, suggestionType);

  if (derivedDate) {
    maybeCreateAutoDueDateCalendarEvent(email, {
      ...analysis,
      due_date: derivedDate,
      suggested_time: derivedTime,
      suggestion_type: suggestionType,
      task_type: taskType,
      recurrence,
    });
  }

  const shouldSuggest =
    analysis?.should_suggest_calendar === true ||
    shouldAutoCreateSuggestion(email, {
      ...analysis,
      due_date: derivedDate,
    });

  if (!shouldSuggest) return null;
  if (!derivedDate) return null;

  const suggestions = loadSuggestions();

  const normalizedTitle = buildSuggestionTitle(email, analysis, suggestionType).toLowerCase().trim();

  const alreadyExists = suggestions.some((item) => {
    const sameEmail = item.gmail_id === email.gmail_id;
    const sameDate = item.due_date === derivedDate;
    const sameTitle = String(item.title || "").toLowerCase().trim() === normalizedTitle;
    const active = item.status !== "dismissed";
    return active && (sameEmail || (sameDate && sameTitle));
  });

  if (alreadyExists) return null;

  const confidence = computeSuggestionConfidence(email, {
    ...analysis,
    due_date: derivedDate,
  }, suggestionType);

  const suggestion = {
    id: `sug_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    gmail_id: email.gmail_id,
    title: buildSuggestionTitle(email, analysis, suggestionType),
    description: analysis?.summary || email.snippet || "",
    due_date: derivedDate,
    time: derivedTime,
    suggested_time: derivedTime,
    suggestion_type: suggestionType,
    task_type: taskType,
    recurrence,
    confidence,
    source_reason: analysis?.reason || "Detected from email content.",
    status: "pending",
    source: "chai",
    created_at: new Date().toISOString(),
  };

  suggestions.push(suggestion);
  saveSuggestions(suggestions);
  return suggestion;
}

function buildEventDateTimeMs(date, time = null) {
  if (!date) return null;

  const safeTime = time && /^\d{2}:\d{2}$/.test(time) ? time : "09:00";
  const iso = `${date}T${safeTime}:00`;
  const dt = new Date(iso);

  const ms = dt.getTime();
  if (!Number.isFinite(ms)) return null;
  return ms;
}

function getEffectiveAlertsForEvent(event) {
  const settings = loadSettings();

  if (settings.calendar_alerts_enabled === false) return [];

  const eventCustomAlerts = normalizeAlertList(event?.custom_alerts);
  const usesCustom = event?.use_custom_alerts === true;

  if (usesCustom) {
    return eventCustomAlerts;
  }

  if (settings.calendar_alerts_apply_to_all_events === false) {
    return [];
  }

  return normalizeAlertList(settings.default_calendar_alerts);
}

function buildOccurrenceId(eventId, occurrenceDate) {
  return `${eventId}__${occurrenceDate}`;
}

function getOccurrenceEventTimeMs(event, occurrenceDate) {
  return buildEventDateTimeMs(occurrenceDate, event.time);
}

function isRecurringEvent(event) {
  return !!normalizeRecurringRule(event?.recurrence);
}

function isOccurrenceDeleted(event, occurrenceDate) {
  const deleted = Array.isArray(event.deleted_occurrences) ? event.deleted_occurrences : [];
  return deleted.includes(occurrenceDate);
}

function isOccurrenceCompleted(event, occurrenceDate) {
  if (event.completed === true) return true;
  const completed = Array.isArray(event.completed_occurrences) ? event.completed_occurrences : [];
  return completed.includes(occurrenceDate);
}

function isNonCompletablePastDue(event, occurrenceDate, nowMs = Date.now()) {
  if (normalizeTaskType(event.task_type, event.suggestion_type) !== "non-completable") {
    return false;
  }

  const dueMs = getOccurrenceEventTimeMs(event, occurrenceDate) || buildEventDateTimeMs(occurrenceDate, "23:59");
  return dueMs !== null && nowMs > dueMs;
}

function getRecurringOccurrencesForRange(event, rangeStart, rangeEnd) {
  const recurrence = normalizeRecurringRule(event.recurrence);
  const occurrences = [];
  const eventDate = new Date(`${event.date}T00:00:00`);

  if (Number.isNaN(eventDate.getTime())) return occurrences;

  if (!recurrence) {
    const ymd = event.date;
    if (
      ymd &&
      startOfDay(eventDate).getTime() >= startOfDay(rangeStart).getTime() &&
      startOfDay(eventDate).getTime() <= startOfDay(rangeEnd).getTime() &&
      !isOccurrenceDeleted(event, ymd)
    ) {
      occurrences.push(ymd);
    }
    return occurrences;
  }

  let cursor = new Date(eventDate);
  const hardLimit = 500;
  let iterations = 0;

  while (cursor.getTime() <= startOfDay(rangeEnd).getTime() && iterations < hardLimit) {
    const ymd = formatDateYMD(cursor);

    if (
      startOfDay(cursor).getTime() >= startOfDay(rangeStart).getTime() &&
      startOfDay(cursor).getTime() <= startOfDay(rangeEnd).getTime()
    ) {
      if (!isOccurrenceDeleted(event, ymd)) {
        occurrences.push(ymd);
      }
    }

    if (recurrence.frequency === "weekly") {
      cursor.setDate(cursor.getDate() + (7 * recurrence.interval));
    } else if (recurrence.frequency === "monthly") {
      cursor.setMonth(cursor.getMonth() + recurrence.interval);
    } else {
      break;
    }

    iterations += 1;
  }

  return occurrences;
}

function buildExpandedEvent(event, occurrenceDate, nowMs = Date.now()) {
  const completed = isOccurrenceCompleted(event, occurrenceDate);
  const autoCompleted = isNonCompletablePastDue(event, occurrenceDate, nowMs);

  return {
    ...event,
    kind: "event",
    occurrence_date: occurrenceDate,
    occurrence_id: buildOccurrenceId(event.id, occurrenceDate),
    is_recurring_instance: isRecurringEvent(event),
    effective_status: completed || autoCompleted ? "completed" : (event.status || "active"),
    is_completed: completed || autoCompleted,
    task_type: normalizeTaskType(event.task_type, event.suggestion_type),
    effective_alerts: getEffectiveAlertsForEvent(event),
  };
}

function wasAlertAlreadyFired(alertLog, eventId, occurrenceDate, alertId) {
  const eventLog = alertLog[eventId] || {};
  const occurrenceLog = eventLog[occurrenceDate] || {};
  const legacyEventLevel = eventLog[alertId];
  const legacySingleLevel = eventLog.single && eventLog.single[alertId];

  return Boolean(
    occurrenceLog[alertId] ||
    legacyEventLevel ||
    legacySingleLevel
  );
}

function shouldFireTimedAlert(nowMs, fireAtMs, eventTimeMs) {
  if (!Number.isFinite(fireAtMs) || !Number.isFinite(eventTimeMs)) return false;
  if (nowMs < fireAtMs) return false;
  if (nowMs > fireAtMs + CALENDAR_ALERT_GRACE_MS) return false;
  if (eventTimeMs < fireAtMs) return false;
  return true;
}

function getPendingCalendarAlerts(nowMs = Date.now()) {
  const events = loadCalendarEvents()
    .map(ensureEventShape)
    .filter((item) => item.status === "active");
  const alertLog = loadCalendarAlertLog();
  const pending = [];

  const now = new Date(nowMs);
  const rangeStart = addDays(startOfDay(now), -7);
  const rangeEnd = addDays(endOfDay(now), 60);

  for (const event of events) {
    const alerts = getEffectiveAlertsForEvent(event);
    if (!alerts.length) continue;

    const occurrences = getRecurringOccurrencesForRange(event, rangeStart, rangeEnd);

    for (const occurrenceDate of occurrences) {
      if (isOccurrenceCompleted(event, occurrenceDate)) continue;

      const taskType = normalizeTaskType(event.task_type, event.suggestion_type);
      const eventTimeMs = getOccurrenceEventTimeMs(event, occurrenceDate);
      if (!eventTimeMs) continue;

      if (taskType === "non-completable" && nowMs > eventTimeMs) {
        continue;
      }

      if (taskType === "completable" && nowMs > eventTimeMs) {
        pending.push({
          event_id: event.id,
          occurrence_date: occurrenceDate,
          occurrence_id: buildOccurrenceId(event.id, occurrenceDate),
          alert_id: "overdue_completable",
          alert_label: "Overdue",
          minutes_before: 0,
          title: event.title || "Incomplete task",
          event_date: occurrenceDate,
          event_time: event.time || null,
          gmail_id: event.gmail_id || "",
          description: event.description || "",
          type: event.type || "manual",
          task_type: taskType,
          overdue: true,
        });
        continue;
      }

      for (const alert of alerts) {
        const fireAtMs = eventTimeMs - alert.minutes_before * 60 * 1000;

        if (!shouldFireTimedAlert(nowMs, fireAtMs, eventTimeMs)) continue;
        if (wasAlertAlreadyFired(alertLog, event.id, occurrenceDate, alert.id)) continue;

        pending.push({
          event_id: event.id,
          occurrence_date: occurrenceDate,
          occurrence_id: buildOccurrenceId(event.id, occurrenceDate),
          alert_id: alert.id,
          alert_label: alert.label,
          minutes_before: alert.minutes_before,
          title: event.title || "Upcoming event",
          event_date: occurrenceDate,
          event_time: event.time || null,
          gmail_id: event.gmail_id || "",
          description: event.description || "",
          type: event.type || "manual",
          task_type: taskType,
          overdue: false,
        });
      }
    }
  }

  return pending.sort((a, b) => b.minutes_before - a.minutes_before);
}

function markCalendarAlertFired(eventId, alertId, occurrenceDate = null) {
  const log = loadCalendarAlertLog();

  if (!log[eventId]) {
    log[eventId] = {};
  }

  const timestamp = new Date().toISOString();

  log[eventId][alertId] = timestamp;

  const occDate = occurrenceDate || "single";
  if (!log[eventId][occDate] || typeof log[eventId][occDate] !== "object") {
    log[eventId][occDate] = {};
  }

  log[eventId][occDate][alertId] = timestamp;
  saveCalendarAlertLog(log);

  return timestamp;
}

function ensureNotificationRecordShape(record = {}) {
  return {
    first_seen_at: record.first_seen_at || null,
    unread_at: record.unread_at || null,
    read_at: record.read_at || null,
    replied: record.replied === true,
    replied_at: record.replied_at || null,
    alerts: {
      unread: record.alerts?.unread || {},
      unreplied: record.alerts?.unreplied || {},
    },
    last_notified_at: record.last_notified_at || null,
    count: Number(record.count || 0),
    last_score: Number(record.last_score || 0),
    cadence_label: String(record.cadence_label || ""),
    sound: Boolean(record.sound),
    subject: String(record.subject || ""),
    from: String(record.from || ""),
    thread_id: String(record.thread_id || ""),
  };
}

function getFallbackFirstSeenMs(item) {
  const fromInternal = Number(item?.internal_date_ms || 0);
  if (Number.isFinite(fromInternal) && fromInternal > 0) return fromInternal;

  const parsedDate = new Date(item?.date || 0).getTime();
  if (Number.isFinite(parsedDate) && parsedDate > 0) return parsedDate;

  return Date.now();
}

function hasThreadReplyFlag(item) {
  return item?.has_user_reply === true;
}

function reconcileNotificationsWithAnalysis(items) {
  const notifications = loadNotifications();
  const nowIso = new Date().toISOString();

  for (const item of Array.isArray(items) ? items : []) {
    const record = ensureNotificationRecordShape(notifications[item.gmail_id] || {});
    const fallbackFirstSeenMs = getFallbackFirstSeenMs(item);

    if (!record.first_seen_at) {
      record.first_seen_at = new Date(fallbackFirstSeenMs).toISOString();
    }

    record.subject = item.subject || record.subject || "";
    record.from = item.from || record.from || "";
    record.thread_id = item.thread_id || record.thread_id || "";
    record.last_score = Number(item.analysis?.importance_score || record.last_score || 0);

    if (item.is_unread) {
      if (!record.unread_at) {
        record.unread_at = nowIso;
      }
      record.read_at = null;
    } else {
      if (!record.read_at) {
        record.read_at = nowIso;
      }
      record.unread_at = null;
    }

    if (hasThreadReplyFlag(item)) {
      record.replied = true;
      if (!record.replied_at) {
        record.replied_at = nowIso;
      }
    } else if (!record.replied) {
      record.replied = false;
      record.replied_at = null;
    }

    notifications[item.gmail_id] = record;
  }

  saveNotifications(notifications);
  return notifications;
}

function buildEmailAlertCadenceLabel(type, intervalMinutes) {
  return `${type}:${intervalMinutes}`;
}

function parseEmailAlertCadenceLabel(label) {
  const raw = String(label || "");
  const [type, interval] = raw.split(":");
  const parsedInterval = Number(interval);

  return {
    type: type === "unreplied" ? "unreplied" : "unread",
    interval_minutes: Number.isFinite(parsedInterval) && parsedInterval >= 0 ? Math.round(parsedInterval) : 0,
  };
}

function getEmailAlertItems(nowMs = Date.now()) {
  const settings = loadSettings();
  const emailAlerts = normalizeEmailAlerts(settings.email_alerts);

  if (emailAlerts.enabled === false) {
    return [];
  }

  const items = loadPreviousAnalysis();
  const notifications = loadNotifications();
  const results = [];

  for (const item of items) {
    const score = Number(item?.analysis?.importance_score || 1);
    if (score < emailAlerts.urgent_threshold) continue;

    const record = ensureNotificationRecordShape(notifications[item.gmail_id] || {});
    const firstSeenMs = new Date(record.first_seen_at || 0).getTime() || getFallbackFirstSeenMs(item);
    const readAtMs = new Date(record.read_at || 0).getTime();

    if (item.is_unread && emailAlerts.unread_alerts.enabled) {
      for (const interval of emailAlerts.unread_alerts.intervals_minutes) {
        const firedAt = record.alerts?.unread?.[String(interval)];
        const fireAtMs = firstSeenMs + interval * 60 * 1000;

        if (firedAt) continue;
        if (nowMs < fireAtMs) continue;

        results.push({
          gmail_id: item.gmail_id,
          subject: item.subject || "Important unread email",
          from: item.from || "Unknown sender",
          score,
          sound: interval === 0,
          cadence_label: buildEmailAlertCadenceLabel("unread", interval),
          type: "unread",
          interval_minutes: interval,
          interval_label: buildAfterLabelFromMinutes(interval),
        });
      }
      continue;
    }

    if (!item.is_unread && !hasThreadReplyFlag(item) && emailAlerts.unreplied_alerts.enabled) {
      if (!Number.isFinite(readAtMs) || readAtMs <= 0) continue;

      for (const interval of emailAlerts.unreplied_alerts.intervals_minutes) {
        const firedAt = record.alerts?.unreplied?.[String(interval)];
        const fireAtMs = readAtMs + interval * 60 * 1000;

        if (firedAt) continue;
        if (nowMs < fireAtMs) continue;

        results.push({
          gmail_id: item.gmail_id,
          subject: item.subject || "Important unreplied email",
          from: item.from || "Unknown sender",
          score,
          sound: false,
          cadence_label: buildEmailAlertCadenceLabel("unreplied", interval),
          type: "unreplied",
          interval_minutes: interval,
          interval_label: buildAfterLabelFromMinutes(interval),
        });
      }
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.interval_minutes - b.interval_minutes;
  });

  return results;
}

function getUnreadAlertItems() {
  return getEmailAlertItems();
}

function markEmailAlertNotified(gmailId, type = "unread", intervalMinutes = 0, meta = {}) {
  const notifications = loadNotifications();
  const record = ensureNotificationRecordShape(notifications[gmailId] || {});
  const timestamp = new Date().toISOString();
  const intervalKey = String(Math.max(0, Number(intervalMinutes) || 0));
  const normalizedType = type === "unreplied" ? "unreplied" : "unread";

  if (!record.alerts[normalizedType]) {
    record.alerts[normalizedType] = {};
  }

  record.alerts[normalizedType][intervalKey] = timestamp;
  record.last_notified_at = timestamp;
  record.count = Number(record.count || 0) + 1;
  record.last_score = Number(meta.score || record.last_score || 0);
  record.cadence_label = meta.cadence_label || buildEmailAlertCadenceLabel(normalizedType, intervalKey);
  record.sound = Boolean(meta.sound);

  notifications[gmailId] = record;
  saveNotifications(notifications);
  return record;
}

function markNotified(gmailId, meta = {}) {
  const parsed = parseEmailAlertCadenceLabel(meta.cadence_label);
  return markEmailAlertNotified(
    gmailId,
    meta.alert_type || parsed.type,
    meta.interval_minutes ?? parsed.interval_minutes,
    meta
  );
}

function markEmailReplied(gmailId) {
  const notifications = loadNotifications();
  const record = ensureNotificationRecordShape(notifications[gmailId] || {});
  const timestamp = new Date().toISOString();

  record.replied = true;
  record.replied_at = record.replied_at || timestamp;
  notifications[gmailId] = record;
  saveNotifications(notifications);
  return record;
}

async function hasUserReplyInThread(gmail, threadId, originalInternalDateMs) {
  if (!threadId) return false;

  try {
    const thread = await gmail.users.threads.get({
      userId: "me",
      id: threadId,
      format: "metadata",
      metadataHeaders: ["From", "Date"],
    });

    const messages = thread.data.messages || [];

    return messages.some((message) => {
      const labelIds = Array.isArray(message.labelIds) ? message.labelIds : [];
      const internalDate = Number(message.internalDate || 0);
      return labelIds.includes("SENT") && internalDate > Number(originalInternalDateMs || 0);
    });
  } catch (_err) {
    return false;
  }
}

async function runIncrementalSync(options = {}) {
  const auth = ensureGoogleAuth();
  const gmail = google.gmail({ version: "v1", auth });

  const MAX_UNREAD_FETCH = Number(options.maxUnreadFetch || 15);
  const MAX_RECENT_FETCH = Number(options.maxRecentFetch || 15);
  const MAX_NEW_AI_CALLS = Number(options.maxNewAiCalls || 8);

  let unreadResponse;
  let recentResponse;

  try {
    unreadResponse = await gmail.users.messages.list({
      userId: "me",
      maxResults: MAX_UNREAD_FETCH,
      q: "in:inbox is:unread newer_than:60d",
    });

    recentResponse = await gmail.users.messages.list({
      userId: "me",
      maxResults: MAX_RECENT_FETCH,
      q: "in:inbox newer_than:2d",
    });
  } catch (err) {
    throw new Error(`Gmail sync failed: ${err.message}`);
  }

  const unreadMessages = unreadResponse.data.messages || [];
  const recentMessages = recentResponse.data.messages || [];

  const combinedMap = new Map();

  for (const msg of unreadMessages) combinedMap.set(msg.id, msg);
  for (const msg of recentMessages) combinedMap.set(msg.id, msg);

  const messages = Array.from(combinedMap.values());

  const previousAnalysis = loadPreviousAnalysis();
  const previousById = new Map(previousAnalysis.map((item) => [item.gmail_id, item]));

  const analyzed = [];
  let aiCalls = 0;
  let cacheHits = 0;
  let ruleClassified = 0;
  let skippedForCost = 0;

  for (const message of messages) {
    const detail = await gmail.users.messages.get({
      userId: "me",
      id: message.id,
      format: "full",
    });

    const payload = detail.data.payload || {};
    const headers = payload.headers || [];
    const labelIds = detail.data.labelIds || [];
    const internalDateMs = Number(detail.data.internalDate || 0);

    const email = {
      gmail_id: detail.data.id,
      thread_id: detail.data.threadId,
      from: extractHeader(headers, "From"),
      subject: extractHeader(headers, "Subject"),
      date: extractHeader(headers, "Date"),
      snippet: detail.data.snippet || "",
      is_unread: labelIds.includes("UNREAD"),
      label_ids: labelIds,
      internal_date_ms: internalDateMs,
      has_user_reply: false,
    };

    if (!email.is_unread) {
      email.has_user_reply = await hasUserReplyInThread(gmail, email.thread_id, email.internal_date_ms);
    }

    const existing = previousById.get(email.gmail_id);

    if (existing) {
      analyzed.push({
        ...email,
        analysis: existing.analysis,
      });
      maybeCreateSuggestionFromAnalysis(email, existing.analysis);
      cacheHits++;
      continue;
    }

    if (looksLowPriority(email)) {
      analyzed.push({
        ...email,
        analysis: makeLowPriorityAnalysis(),
      });
      ruleClassified++;
      continue;
    }

    if (aiCalls >= MAX_NEW_AI_CALLS) {
      analyzed.push({
        ...email,
        analysis: makeSkippedAnalysis(),
      });
      skippedForCost++;
      continue;
    }

    const analysis = await analyzeEmailWithOpenAI(email);
    aiCalls++;

    analyzed.push({
      ...email,
      analysis,
    });

    maybeCreateSuggestionFromAnalysis(email, analysis);
  }

  analyzed.sort((a, b) => {
    const scoreA = a.analysis?.importance_score || 1;
    const scoreB = b.analysis?.importance_score || 1;
    const dateA = new Date(a.date || 0).getTime();
    const dateB = new Date(b.date || 0).getTime();

    if (scoreB !== scoreA) return scoreB - scoreA;
    return dateB - dateA;
  });

  saveAnalysis(analyzed);
  reconcileNotificationsWithAnalysis(analyzed);

  return {
    totalCandidates: messages.length,
    reusedFromCache: cacheHits,
    ruleClassified,
    newAiCalls: aiCalls,
    skippedForCost,
    unreadFetchLimit: MAX_UNREAD_FETCH,
    recentFetchLimit: MAX_RECENT_FETCH,
    maxNewAiCalls: MAX_NEW_AI_CALLS,
    items: analyzed,
  };
}

function getDashboardItems(options = {}) {
  const settings = loadSettings();
  const sortMode = options.sort || settings.default_sort || "urgent";
  const filterMode = options.filter || "all";

  let items = loadPreviousAnalysis();
  const urgentThreshold = normalizeEmailAlerts(settings.email_alerts).urgent_threshold;

  items = items.filter((item) => {
    const score = item.analysis?.importance_score || 1;
    const hasDueDate = !!item.analysis?.due_date;

    if (filterMode === "unread") return item.is_unread;
    if (filterMode === "urgent") return score >= urgentThreshold;
    if (filterMode === "urgent-unread") return score >= urgentThreshold && item.is_unread;
    if (filterMode === "due-date") return hasDueDate;

    return true;
  });

  items.sort((a, b) => {
    const scoreA = a.analysis?.importance_score || 1;
    const scoreB = b.analysis?.importance_score || 1;
    const dateA = new Date(a.date || 0).getTime();
    const dateB = new Date(b.date || 0).getTime();

    if (sortMode === "recent") return dateB - dateA;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return dateB - dateA;
  });

  return items;
}

function createSuggestion(payload) {
  const suggestions = loadSuggestions();

  const suggestionType =
    payload.suggestion_type || detectSuggestionType(
      { subject: payload.subject || payload.title, snippet: payload.description || "", gmail_id: payload.gmail_id || "" },
      { summary: payload.summary || "", due_date: payload.due_date || null }
    );

  const title = payload.title || payload.subject || "Follow up";
  const dueDate =
    payload.due_date ||
    extractDateFromText(`${payload.subject || ""} ${payload.summary || ""} ${payload.description || ""}`, payload.reference_date || null);

  if (!dueDate) {
    throw new Error("A date is required before creating a calendar suggestion.");
  }

  const taskType = normalizeTaskType(payload.task_type, suggestionType);
  const recurrence = normalizeRecurringRule(payload.recurrence) ||
    detectRecurringRule(`${payload.subject || ""} ${payload.summary || ""} ${payload.description || ""}`);

  const suggestion = {
    id: `sug_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    gmail_id: payload.gmail_id || "",
    title,
    description: payload.description || payload.summary || "",
    due_date: dueDate,
    time: payload.time || payload.suggested_time || null,
    suggested_time: payload.time || payload.suggested_time || null,
    suggestion_type: suggestionType,
    task_type: taskType,
    recurrence,
    confidence: Number(payload.confidence || 3),
    source_reason: payload.source_reason || "Created from dashboard.",
    status: "pending",
    source: "chai",
    created_at: new Date().toISOString(),
  };

  suggestions.push(suggestion);
  saveSuggestions(suggestions);
  return suggestion;
}

function buildCalendarRequestBody({ title, description, date, time, timezone, recurrence = null }) {
  const requestBody = {};

  if (time) {
    const startDateTime = `${date}T${time}:00`;
    const start = new Date(startDateTime);
    const end = new Date(start.getTime() + 60 * 60 * 1000);

    const pad = (n) => String(n).padStart(2, "0");
    const toLocalIso = (d) =>
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
        d.getHours()
      )}:${pad(d.getMinutes())}:00`;

    requestBody.summary = title;
    requestBody.description = description || "";
    requestBody.start = {
      dateTime: toLocalIso(start),
      timeZone: timezone,
    };
    requestBody.end = {
      dateTime: toLocalIso(end),
      timeZone: timezone,
    };
  } else {
    requestBody.summary = title;
    requestBody.description = description || "";
    requestBody.start = { date };
    requestBody.end = { date };
  }

  const normalizedRecurrence = normalizeRecurringRule(recurrence);
  if (normalizedRecurrence) {
    if (normalizedRecurrence.frequency === "weekly") {
      requestBody.recurrence = [`RRULE:FREQ=WEEKLY;INTERVAL=${normalizedRecurrence.interval}`];
    } else if (normalizedRecurrence.frequency === "monthly") {
      requestBody.recurrence = [`RRULE:FREQ=MONTHLY;INTERVAL=${normalizedRecurrence.interval}`];
    }
  }

  return requestBody;
}

async function createCalendarEvent({ title, date, description, time = null, recurrence = null }) {
  if (!title || !date) {
    throw new Error("title and date are required.");
  }

  const settings = loadSettings();
  const auth = ensureGoogleAuth();
  const calendar = google.calendar({ version: "v3", auth });

  const requestBody = buildCalendarRequestBody({
    title,
    description,
    date,
    time,
    timezone: settings.timezone || "America/Toronto",
    recurrence,
  });

  const event = await calendar.events.insert({
    calendarId: "primary",
    requestBody,
  });

  return event.data;
}

async function approveSuggestion(payload) {
  const { id, title, due_date, description, time = null } = payload;
  const suggestions = loadSuggestions();
  const suggestion = suggestions.find((item) => item.id === id);

  if (!suggestion) {
    throw new Error("Suggestion not found.");
  }

  const googleEvent = await createCalendarEvent({
    title: title || suggestion.title,
    date: due_date || suggestion.due_date,
    description: description || suggestion.description,
    time: time || suggestion.time || suggestion.suggested_time || null,
    recurrence: suggestion.recurrence || null,
  });

  suggestion.title = title || suggestion.title;
  suggestion.due_date = due_date || suggestion.due_date;
  suggestion.description = description || suggestion.description;
  suggestion.time = time || suggestion.time || suggestion.suggested_time || null;
  suggestion.status = "created";
  suggestion.google_event_id = googleEvent.id;
  saveSuggestions(suggestions);

  const events = loadCalendarEvents();
  events.push({
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    source: "chai",
    gmail_id: suggestion.gmail_id || "",
    title: suggestion.title,
    description: suggestion.description || "",
    date: suggestion.due_date,
    time: suggestion.time || null,
    type: suggestion.suggestion_type || "suggestion-approved",
    suggestion_type: suggestion.suggestion_type || "general",
    task_type: normalizeTaskType(suggestion.task_type, suggestion.suggestion_type),
    recurrence: normalizeRecurringRule(suggestion.recurrence),
    completed_occurrences: [],
    deleted_occurrences: [],
    completed: false,
    completed_at: null,
    status: "active",
    google_event_id: googleEvent.id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    confidence: suggestion.confidence || 0,
    source_reason: suggestion.source_reason || "",
    use_custom_alerts: false,
    custom_alerts: [],
  });
  saveCalendarEvents(events);

  return {
    suggestion,
    event: googleEvent,
  };
}

async function createManualCalendarEvent(payload) {
  const {
    title,
    date,
    description,
    time = null,
    push_to_google = true,
    use_custom_alerts = false,
    custom_alerts = [],
    task_type = "completable",
    recurrence = null,
    suggestion_type = "manual",
  } = payload;

  if (!title || !date) {
    throw new Error("title and date are required.");
  }

  let googleEventId = null;

  if (push_to_google) {
    const googleEvent = await createCalendarEvent({
      title,
      date,
      description,
      time,
      recurrence,
    });
    googleEventId = googleEvent.id || null;
  }

  const events = loadCalendarEvents();
  const event = {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    source: "user",
    gmail_id: "",
    title,
    description: description || "",
    date,
    time: time || null,
    type: "manual",
    suggestion_type,
    task_type: normalizeTaskType(task_type, suggestion_type),
    recurrence: normalizeRecurringRule(recurrence),
    completed_occurrences: [],
    deleted_occurrences: [],
    completed: false,
    completed_at: null,
    status: "active",
    google_event_id: googleEventId,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    use_custom_alerts: use_custom_alerts === true,
    custom_alerts: normalizeAlertList(custom_alerts),
  };

  events.push(event);
  saveCalendarEvents(events);
  return event;
}

function updateCalendarEventAlerts(payload) {
  const { id, use_custom_alerts = false, custom_alerts = [] } = payload || {};
  const events = loadCalendarEvents();
  const event = events.find((item) => item.id === id);

  if (!event) {
    throw new Error("Event not found.");
  }

  event.use_custom_alerts = use_custom_alerts === true;
  event.custom_alerts = normalizeAlertList(custom_alerts);
  event.updated_at = new Date().toISOString();

  saveCalendarEvents(events);
  return event;
}

function completeCalendarItem(payload) {
  const { kind, id, occurrence_date = null } = payload || {};

  if (kind !== "event") {
    throw new Error("Only events can be completed.");
  }

  const events = loadCalendarEvents();
  const event = events.find((item) => item.id === id);

  if (!event) {
    throw new Error("Event not found.");
  }

  const shaped = ensureEventShape(event);
  const taskType = normalizeTaskType(shaped.task_type, shaped.suggestion_type);

  if (taskType !== "completable") {
    throw new Error("Only completable tasks can be manually checked off.");
  }

  if (isRecurringEvent(shaped)) {
    if (!occurrence_date) {
      throw new Error("occurrence_date is required for recurring task completion.");
    }

    if (!Array.isArray(event.completed_occurrences)) {
      event.completed_occurrences = [];
    }

    if (!event.completed_occurrences.includes(occurrence_date)) {
      event.completed_occurrences.push(occurrence_date);
    }
  } else {
    event.completed = true;
    event.completed_at = new Date().toISOString();
    event.status = "completed";
  }

  event.updated_at = new Date().toISOString();
  saveCalendarEvents(events);
  return event;
}

function dismissSuggestion(id) {
  const suggestions = loadSuggestions();
  const suggestion = suggestions.find((item) => item.id === id);

  if (!suggestion) {
    throw new Error("Suggestion not found.");
  }

  suggestion.status = "dismissed";
  saveSuggestions(suggestions);
  return suggestion;
}

async function deleteCalendarItem(payload) {
  const { kind, id, delete_mode = "single", occurrence_date = null } = payload;

  if (kind === "suggestion") {
    const suggestions = loadSuggestions();
    const next = suggestions.filter((item) => item.id !== id);
    saveSuggestions(next);
    return { ok: true };
  }

  if (kind === "event") {
    const events = loadCalendarEvents();
    const event = events.find((item) => item.id === id);

    if (!event) {
      throw new Error("Event not found.");
    }

    const shaped = ensureEventShape(event);

    if (isRecurringEvent(shaped) && delete_mode === "single") {
      if (!occurrence_date) {
        throw new Error("occurrence_date is required to delete one recurring occurrence.");
      }

      if (!Array.isArray(event.deleted_occurrences)) {
        event.deleted_occurrences = [];
      }

      if (!event.deleted_occurrences.includes(occurrence_date)) {
        event.deleted_occurrences.push(occurrence_date);
      }

      event.updated_at = new Date().toISOString();
      saveCalendarEvents(events);
      return { ok: true, deleted: "single-occurrence" };
    }

    if (event.google_event_id) {
      try {
        const auth = ensureGoogleAuth();
        const calendar = google.calendar({ version: "v3", auth });
        await calendar.events.delete({
          calendarId: "primary",
          eventId: event.google_event_id,
        });
      } catch (_err) {
        // ignore delete failure so local cleanup still works
      }
    }

    const next = events.filter((item) => item.id !== id);
    saveCalendarEvents(next);
    return { ok: true, deleted: "entire-event" };
  }

  throw new Error("Unknown calendar item type.");
}

function getCalendarItems(options = {}) {
  const {
    sort = "due-date",
    date = null,
    type = "all",
    include_completed = true,
    expand_recurring = true,
  } = options;

  const suggestions = loadSuggestions()
    .filter((item) => item.status !== "dismissed")
    .map((item) => ({
      id: item.id,
      kind: "suggestion",
      source: item.source || "chai",
      gmail_id: item.gmail_id || "",
      title: item.title || "Follow up",
      description: item.description || "",
      date: item.due_date || "",
      occurrence_date: item.due_date || "",
      time: item.time || item.suggested_time || null,
      type: item.suggestion_type || "suggestion",
      suggestion_type: item.suggestion_type || "general",
      task_type: normalizeTaskType(item.task_type, item.suggestion_type),
      recurrence: normalizeRecurringRule(item.recurrence),
      status: item.status || "pending",
      effective_status: item.status || "pending",
      is_completed: false,
      google_event_id: item.google_event_id || null,
      created_at: item.created_at || "",
      confidence: item.confidence || 0,
      source_reason: item.source_reason || "",
      use_custom_alerts: false,
      custom_alerts: [],
      effective_alerts: [],
      is_recurring_instance: false,
      occurrence_id: item.id,
    }));

  const rawEvents = loadCalendarEvents().map(ensureEventShape);
  const nowMs = Date.now();

  let eventRows = [];

  if (expand_recurring) {
    const rangeStart = addDays(startOfDay(new Date()), -90);
    const rangeEnd = addDays(endOfDay(new Date()), 365);

    for (const event of rawEvents) {
      const occurrences = getRecurringOccurrencesForRange(event, rangeStart, rangeEnd);

      for (const occurrenceDate of occurrences) {
        eventRows.push(buildExpandedEvent({
          ...event,
          kind: "event",
          source: event.source || "user",
          gmail_id: event.gmail_id || "",
          title: event.title || "Calendar item",
          description: event.description || "",
          date: event.date || "",
          time: event.time || null,
          type: event.type || "manual",
          status: event.status || "active",
          google_event_id: event.google_event_id || null,
          created_at: event.created_at || "",
          confidence: event.confidence || 0,
          source_reason: event.source_reason || "",
          use_custom_alerts: event.use_custom_alerts === true,
          custom_alerts: normalizeAlertList(event.custom_alerts),
        }, occurrenceDate, nowMs));
      }
    }
  } else {
    eventRows = rawEvents.map((event) => ({
      ...event,
      kind: "event",
      source: event.source || "user",
      gmail_id: event.gmail_id || "",
      title: event.title || "Calendar item",
      description: event.description || "",
      occurrence_date: event.date || "",
      occurrence_id: event.id,
      time: event.time || null,
      type: event.type || "manual",
      effective_status: event.status || "active",
      is_completed: event.completed === true,
      use_custom_alerts: event.use_custom_alerts === true,
      custom_alerts: normalizeAlertList(event.custom_alerts),
      effective_alerts: getEffectiveAlertsForEvent(event),
      is_recurring_instance: false,
    }));
  }

  let combined = [...suggestions, ...eventRows];

  if (date) {
    combined = combined.filter((item) => item.occurrence_date === date);
  }

  if (type === "meeting") {
    combined = combined.filter((item) => item.suggestion_type === "meeting");
  } else if (type === "task") {
    combined = combined.filter((item) => item.task_type === "completable");
  } else if (type === "non-completable") {
    combined = combined.filter((item) => item.task_type === "non-completable");
  }

  if (!include_completed) {
    combined = combined.filter((item) => !item.is_completed);
  }

  if (sort === "most recent") {
    combined.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
  } else if (sort === "meeting") {
    combined.sort((a, b) => {
      const aMeeting = a.suggestion_type === "meeting" ? 0 : 1;
      const bMeeting = b.suggestion_type === "meeting" ? 0 : 1;
      if (aMeeting !== bMeeting) return aMeeting - bMeeting;
      return `${a.occurrence_date || ""} ${a.time || "00:00"}`.localeCompare(`${b.occurrence_date || ""} ${b.time || "00:00"}`);
    });
  } else if (sort === "task") {
    combined.sort((a, b) => {
      const aTask = a.task_type === "completable" ? 0 : 1;
      const bTask = b.task_type === "completable" ? 0 : 1;
      if (aTask !== bTask) return aTask - bTask;
      return `${a.occurrence_date || ""} ${a.time || "00:00"}`.localeCompare(`${b.occurrence_date || ""} ${b.time || "00:00"}`);
    });
  } else if (sort === "date created") {
    combined.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
  } else {
    combined.sort((a, b) => {
      const aKey = `${a.occurrence_date || ""} ${a.time || "00:00"}`;
      const bKey = `${b.occurrence_date || ""} ${b.time || "00:00"}`;
      return aKey.localeCompare(bKey);
    });
  }

  return combined;
}

function getUpcomingEventsData(options = {}) {
  return getCalendarItems({
    sort: options.sort || "due-date",
    date: options.date || null,
    type: options.type || "all",
    include_completed: options.include_completed !== false,
    expand_recurring: true,
  }).filter((item) => item.kind === "event");
}

function decodeBase64Url(value) {
  if (!value) return "";

  const normalized = String(value)
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padding = normalized.length % 4 === 0
    ? ""
    : "=".repeat(4 - (normalized.length % 4));

  try {
    return Buffer.from(normalized + padding, "base64").toString("utf8");
  } catch (_err) {
    return "";
  }
}

function htmlToPlainText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function extractBodyTextFromPayload(payload) {
  if (!payload) return "";

  const directMime = String(payload.mimeType || "").toLowerCase();
  const directData = payload.body?.data ? decodeBase64Url(payload.body.data) : "";

  if (directData) {
    if (directMime.includes("text/plain")) {
      return directData.trim();
    }

    if (directMime.includes("text/html")) {
      return htmlToPlainText(directData);
    }
  }

  const parts = Array.isArray(payload.parts) ? payload.parts : [];

  for (const part of parts) {
    const mimeType = String(part.mimeType || "").toLowerCase();

    if (mimeType.includes("text/plain") && part.body?.data) {
      const text = decodeBase64Url(part.body.data).trim();
      if (text) return text;
    }
  }

  for (const part of parts) {
    const mimeType = String(part.mimeType || "").toLowerCase();

    if (mimeType.includes("text/html") && part.body?.data) {
      const text = htmlToPlainText(decodeBase64Url(part.body.data));
      if (text) return text;
    }
  }

  for (const part of parts) {
    const nested = extractBodyTextFromPayload(part);
    if (nested) return nested;
  }

  return "";
}

function getEmailById(gmailId) {
  const items = loadPreviousAnalysis();
  return items.find((item) => item.gmail_id === gmailId) || null;
}

async function getEmailBodyById(gmailId) {
  const id = String(gmailId || "").trim();

  if (!id) {
    throw new Error("gmail_id is required.");
  }

  const auth = ensureGoogleAuth();
  const gmail = google.gmail({ version: "v1", auth });

  const message = await gmail.users.messages.get({
    userId: "me",
    id,
    format: "full",
  });

  const payload = message.data.payload || {};
  const headers = payload.headers || [];

  return {
    gmail_id: message.data.id,
    thread_id: message.data.threadId,
    subject: extractHeader(headers, "Subject"),
    from: extractHeader(headers, "From"),
    date: extractHeader(headers, "Date"),
    snippet: message.data.snippet || "",
    body: extractBodyTextFromPayload(payload),
  };
}

function base64UrlEncode(str) {
  return Buffer.from(str, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function replyToEmail(payload) {
  const gmailId = String(payload?.gmail_id || "").trim();
  const body = String(payload?.body || "").trim();

  if (!gmailId) {
    throw new Error("gmail_id is required.");
  }

  if (!body) {
    throw new Error("Reply body is required.");
  }

  const auth = ensureGoogleAuth();
  const gmail = google.gmail({ version: "v1", auth });

  const original = await gmail.users.messages.get({
    userId: "me",
    id: gmailId,
    format: "metadata",
    metadataHeaders: ["From", "Subject", "Message-ID", "References"],
  });

  const headers = original.data.payload?.headers || [];
  const from = extractHeader(headers, "From");
  const subjectRaw = extractHeader(headers, "Subject") || "";
  const messageIdHeader = extractHeader(headers, "Message-ID");
  const referencesHeader = extractHeader(headers, "References");
  const threadId = original.data.threadId;

  if (!from) {
    throw new Error("Could not determine original sender.");
  }

  const subject = /^re:/i.test(subjectRaw) ? subjectRaw : `Re: ${subjectRaw || "Message"}`;

  const lines = [
    `To: ${from}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "MIME-Version: 1.0",
  ];

  if (messageIdHeader) {
    lines.push(`In-Reply-To: ${messageIdHeader}`);
    lines.push(
      `References: ${referencesHeader ? `${referencesHeader} ${messageIdHeader}` : messageIdHeader}`
    );
  }

  lines.push("");
  lines.push(body);

  const raw = base64UrlEncode(lines.join("\r\n"));

  try {
    const response = await gmail.users.messages.send({
      userId: "me",
      requestBody: {
        raw,
        threadId,
      },
    });

    markEmailReplied(gmailId);

    return {
      ok: true,
      gmail_id: response.data.id,
      thread_id: response.data.threadId,
    };
  } catch (err) {
    const message = String(err?.message || "");
    if (message.toLowerCase().includes("insufficient authentication scopes")) {
      throw new Error(
        "Reply failed: Google is connected without the required Gmail send scope. Reconnect the Google account and grant gmail.send permission."
      );
    }
    throw err;
  }
}

module.exports = {
  saveTokens,
  loadTokens,
  ensureGoogleAuth,
  loadSettings,
  saveSettings,
  loadSuggestions,
  saveSuggestions,
  loadNotifications,
  saveNotifications,
  loadPreviousAnalysis,
  runIncrementalSync,
  getDashboardItems,
  createSuggestion,
  approveSuggestion,
  createCalendarEvent,
  createManualCalendarEvent,
  updateCalendarEventAlerts,
  completeCalendarItem,
  getCalendarItems,
  getUpcomingEventsData,
  dismissSuggestion,
  deleteCalendarItem,
  getUnreadAlertItems,
  getEmailAlertItems,
  markNotified,
  markEmailAlertNotified,
  getPendingCalendarAlerts,
  markCalendarAlertFired,
  getEmailById,
  getEmailBodyById,
  replyToEmail,
};