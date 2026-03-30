const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("chaiAPI", {
  ping: () => "CHAI desktop is connected",

  getDashboardItems: (options = {}) =>
    ipcRenderer.invoke("chai:get-dashboard-items", options),

  getSettings: () =>
    ipcRenderer.invoke("chai:get-settings"),

  saveSettings: (settings) =>
    ipcRenderer.invoke("chai:save-settings", settings),

  refreshNow: () =>
    ipcRenderer.invoke("chai:refresh-now"),

  getSuggestions: () =>
    ipcRenderer.invoke("chai:get-suggestions"),

  createSuggestion: (payload) =>
    ipcRenderer.invoke("chai:create-suggestion", payload),

  approveSuggestion: (payload) =>
    ipcRenderer.invoke("chai:approve-suggestion", payload),

  getCalendarItems: (options = {}) =>
    ipcRenderer.invoke("chai:get-calendar-items", options),

  getUpcomingEventsData: (options = {}) =>
    ipcRenderer.invoke("chai:get-upcoming-events-data", options),

  createManualCalendarEvent: (payload) =>
    ipcRenderer.invoke("chai:create-manual-calendar-event", payload),

  updateCalendarEventAlerts: (payload) =>
    ipcRenderer.invoke("chai:update-calendar-event-alerts", payload),

  completeCalendarItem: (payload) =>
    ipcRenderer.invoke("chai:complete-calendar-item", payload),

  dismissSuggestion: (id) =>
    ipcRenderer.invoke("chai:dismiss-suggestion", id),

  deleteCalendarItem: (payload) =>
    ipcRenderer.invoke("chai:delete-calendar-item", payload),

  getUnreadAlertItems: () =>
    ipcRenderer.invoke("chai:get-unread-alert-items"),

  markNotified: (gmailId, meta = {}) =>
    ipcRenderer.invoke("chai:mark-notified", gmailId, meta),

  getPendingCalendarAlerts: () =>
    ipcRenderer.invoke("chai:get-pending-calendar-alerts"),

  markCalendarAlertFired: (eventId, alertId, occurrenceDate = null) =>
    ipcRenderer.invoke("chai:mark-calendar-alert-fired", eventId, alertId, occurrenceDate),

  getEmailById: (gmailId) =>
    ipcRenderer.invoke("chai:get-email-by-id", gmailId),

  getEmailBody: (gmailId) =>
    ipcRenderer.invoke("chai:get-email-body", gmailId),

  replyToEmail: (payload) =>
    ipcRenderer.invoke("chai:reply-to-email", payload),

  openSettingsWindow: () =>
    ipcRenderer.invoke("chai:open-settings-window"),

  getGoogleConnectionStatus: () =>
    ipcRenderer.invoke("chai:get-google-connection-status"),

  connectGoogle: () =>
    ipcRenderer.invoke("chai:connect-google"),

  onSyncComplete: (callback) => {
    ipcRenderer.removeAllListeners("sync:complete");
    ipcRenderer.on("sync:complete", (_event, result) => callback(result));
  },

  onSyncError: (callback) => {
    ipcRenderer.removeAllListeners("sync:error");
    ipcRenderer.on("sync:error", (_event, message) => callback(message));
  },

  onSyncStatus: (callback) => {
    ipcRenderer.removeAllListeners("sync:status");
    ipcRenderer.on("sync:status", (_event, payload) => callback(payload));
  },

  onCalendarAlertsFired: (callback) => {
    ipcRenderer.removeAllListeners("calendar-alerts:fired");
    ipcRenderer.on("calendar-alerts:fired", (_event, payload) => callback(payload));
  },

  onCalendarAlertsError: (callback) => {
    ipcRenderer.removeAllListeners("calendar-alerts:error");
    ipcRenderer.on("calendar-alerts:error", (_event, message) => callback(message));
  },

  onGoogleConnectionChanged: (callback) => {
    ipcRenderer.removeAllListeners("google:connection-changed");
    ipcRenderer.on("google:connection-changed", (_event, payload) => callback(payload));
  },
});