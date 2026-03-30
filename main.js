const { app, BrowserWindow, ipcMain, Notification, shell, Menu } = require("electron");
const path = require("path");
const http = require("http");
const { URL } = require("url");
const { google } = require("googleapis");

const server = require("./server-core");

let mainWindow = null;
let settingsWindow = null;
let syncInterval = null;
let calendarAlertInterval = null;
let syncInProgress = false;
let lastSyncResult = null;

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
];

function safeSend(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send(channel, payload);
  } catch (_err) {
    // ignore renderer send failures
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 920,
    minWidth: 1200,
    minHeight: 760,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile("index.html");

  mainWindow.once("ready-to-show", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 760,
    height: 760,
    minWidth: 640,
    minHeight: 600,
    parent: mainWindow || null,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWindow.loadFile("settings.html");

  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

function buildAppMenu() {
  const template = [
    {
      label: "CHAI",
      submenu: [
        {
          label: "Settings",
          accelerator: "CmdOrCtrl+,",
          click: () => openSettingsWindow(),
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function stopBackgroundJobs() {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }

  if (calendarAlertInterval) {
    clearInterval(calendarAlertInterval);
    calendarAlertInterval = null;
  }
}

function startBackgroundJobs() {
  stopBackgroundJobs();

  setTimeout(() => {
    runSync("startup");
  }, 1000);

  setTimeout(() => {
    checkCalendarAlerts("startup");
  }, 4000);

  syncInterval = setInterval(() => {
    runSync("scheduled");
  }, 5 * 60 * 1000);

  calendarAlertInterval = setInterval(() => {
    checkCalendarAlerts("scheduled");
  }, 60 * 1000);
}

function getGoogleConnectionStatus() {
  const tokens = server.loadTokens();

  if (!tokens) {
    return {
      connected: false,
      has_tokens: false,
      missing_scopes: GOOGLE_SCOPES,
      granted_scopes: [],
      expires_at: null,
      status_text: "Google is not connected yet.",
    };
  }

  const grantedScopes = String(tokens.scope || "")
    .split(" ")
    .map((item) => item.trim())
    .filter(Boolean);

  const grantedScopeSet = new Set(grantedScopes);
  const missingScopes = GOOGLE_SCOPES.filter((scope) => !grantedScopeSet.has(scope));

  return {
    connected: missingScopes.length === 0,
    has_tokens: true,
    missing_scopes: missingScopes,
    granted_scopes: grantedScopes,
    expires_at: Number(tokens.expiry_date || 0) || null,
    status_text:
      missingScopes.length === 0
        ? "Google is connected."
        : "Google is connected, but some permissions are missing. Reconnect Google.",
  };
}

function buildOAuthClient() {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const redirectUri = String(process.env.GOOGLE_REDIRECT_URI || "").trim();

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      "Missing Google OAuth environment variables. Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI to your .env file."
    );
  }

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

function waitForOAuthCode(redirectUri) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let timeoutId = null;

    const redirectUrl = new URL(redirectUri);
    const hostname = redirectUrl.hostname;
    const port = Number(redirectUrl.port || (redirectUrl.protocol === "https:" ? 443 : 80));
    const expectedPath = redirectUrl.pathname || "/";

    const serverInstance = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url, `${redirectUrl.protocol}//${req.headers.host}`);
        if (reqUrl.pathname !== expectedPath) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }

        const error = reqUrl.searchParams.get("error");
        const code = reqUrl.searchParams.get("code");

        if (error) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`
            <html>
              <body style="font-family: Arial, sans-serif; padding: 24px;">
                <h2>Google connection failed</h2>
                <p>You can close this tab and return to CHAI.</p>
              </body>
            </html>
          `);

          if (!finished) {
            finished = true;
            clearTimeout(timeoutId);
            serverInstance.close(() => reject(new Error(`Google returned an error: ${error}`)));
          }
          return;
        }

        if (!code) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Missing code");
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`
          <html>
            <body style="font-family: Arial, sans-serif; padding: 24px;">
              <h2>Google connected successfully</h2>
              <p>You can close this tab and return to CHAI.</p>
            </body>
          </html>
        `);

        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          serverInstance.close(() => resolve(code));
        }
      } catch (err) {
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          serverInstance.close(() => reject(err));
        }
      }
    });

    serverInstance.on("error", (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(timeoutId);
        reject(err);
      }
    });

    timeoutId = setTimeout(() => {
      if (!finished) {
        finished = true;
        serverInstance.close(() => {
          reject(new Error("Google connection timed out. Please try again."));
        });
      }
    }, 2 * 60 * 1000);

    serverInstance.listen(port, hostname);
  });
}

async function connectGoogle() {
  const oauth2Client = buildOAuthClient();
  const redirectUri = String(process.env.GOOGLE_REDIRECT_URI || "").trim();

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: GOOGLE_SCOPES,
  });

  const waitingForCode = waitForOAuthCode(redirectUri);

  await shell.openExternal(authUrl);

  const code = await waitingForCode;
  const tokenResponse = await oauth2Client.getToken(code);

  const existingTokens = server.loadTokens() || {};
  const newTokens = tokenResponse.tokens || {};

  const mergedTokens = {
    ...existingTokens,
    ...newTokens,
    refresh_token: newTokens.refresh_token || existingTokens.refresh_token || null,
    scope: newTokens.scope || GOOGLE_SCOPES.join(" "),
  };

  server.saveTokens(mergedTokens);

  return getGoogleConnectionStatus();
}

function buildEmailAlertTitle(item) {
  const typeLabel = item.type === "unreplied" ? "unreplied" : "unread";
  return `CHAI Alert: Priority ${item.score} ${typeLabel} email`;
}

function buildEmailAlertBody(item) {
  const parts = [];

  if (item.subject) parts.push(item.subject);
  if (item.from) parts.push(item.from);
  if (item.interval_label) parts.push(item.interval_label);

  return parts.join(" — ") || "Urgent email alert";
}

async function deliverEmailNotifications() {
  const settings = server.loadSettings();
  const alertItems = typeof server.getEmailAlertItems === "function"
    ? server.getEmailAlertItems()
    : server.getUnreadAlertItems();

  if (!alertItems.length) {
    return [];
  }

  const delivered = [];

  for (const item of alertItems) {
    const title = buildEmailAlertTitle(item);
    const body = buildEmailAlertBody(item);

    if (settings.popup_notifications_enabled !== false && Notification.isSupported()) {
      try {
        const notification = new Notification({
          title,
          body,
          silent: !(settings.audio_notifications_enabled !== false && item.sound),
        });

        notification.show();
      } catch (_err) {
        // ignore popup failures
      }
    }

    if (settings.audio_notifications_enabled !== false && item.sound) {
      try {
        shell.beep();
      } catch (_err) {
        // ignore beep failures
      }
    }

    if (typeof server.markEmailAlertNotified === "function") {
      server.markEmailAlertNotified(
        item.gmail_id,
        item.type || "unread",
        item.interval_minutes || 0,
        {
          score: item.score,
          cadence_label: item.cadence_label,
          sound: item.sound,
        }
      );
    } else {
      server.markNotified(item.gmail_id, {
        score: item.score,
        cadence_label: item.cadence_label,
        sound: item.sound,
      });
    }

    delivered.push(item);
  }

  return delivered;
}

async function checkCalendarAlerts(trigger = "scheduled") {
  try {
    const settings = server.loadSettings();

    if (settings.calendar_alerts_enabled === false) {
      return [];
    }

    const pendingAlerts = server.getPendingCalendarAlerts();

    if (!pendingAlerts.length) {
      return [];
    }

    const delivered = [];

    for (const alert of pendingAlerts) {
      const bodyParts = [];

      if (alert.event_date) bodyParts.push(alert.event_date);
      if (alert.event_time) bodyParts.push(alert.event_time);
      if (alert.alert_label) bodyParts.push(alert.alert_label);
      if (alert.overdue) bodyParts.push("Still incomplete");

      const body = bodyParts.join(" • ") || "Upcoming calendar event";

      if (settings.popup_notifications_enabled !== false && Notification.isSupported()) {
        try {
          const notification = new Notification({
            title: alert.overdue
              ? `CHAI Task Overdue: ${alert.title}`
              : `CHAI Calendar Alert: ${alert.title}`,
            body,
            silent: settings.audio_notifications_enabled === false,
          });

          notification.show();
        } catch (_err) {
          // ignore popup failures
        }
      }

      if (settings.audio_notifications_enabled !== false) {
        try {
          shell.beep();
        } catch (_err) {
          // ignore beep failures
        }
      }

      server.markCalendarAlertFired(
        alert.event_id,
        alert.alert_id,
        alert.occurrence_date || null
      );

      delivered.push(alert);
    }

    if (delivered.length) {
      safeSend("calendar-alerts:fired", {
        trigger,
        count: delivered.length,
        items: delivered,
      });
    }

    return delivered;
  } catch (err) {
    const message = String(err?.message || err || "Unknown calendar alert error");
    console.error(`[CHAI] Calendar alert error (${trigger}):`, message);
    safeSend("calendar-alerts:error", message);
    return [];
  }
}

async function runSync(reason = "scheduled") {
  const googleStatus = getGoogleConnectionStatus();

  if (!googleStatus.has_tokens) {
    const result = {
      ok: false,
      skipped: true,
      reason: "google not connected",
      trigger: reason,
      syncedAt: new Date().toISOString(),
    };

    lastSyncResult = result;
    safeSend("sync:status", { state: "waiting-for-google", trigger: reason });
    return result;
  }

  if (syncInProgress) {
    console.log(`[CHAI] Sync skipped (${reason}) because another sync is already running.`);
    return {
      ok: false,
      skipped: true,
      reason: "sync already in progress",
      trigger: reason,
      lastSyncResult,
    };
  }

  syncInProgress = true;
  safeSend("sync:status", { state: "running", trigger: reason });

  try {
    console.log(`[CHAI] Running sync (${reason})...`);

    const result = await server.runIncrementalSync();
    const deliveredNotifications = await deliverEmailNotifications();

    const enrichedResult = {
      ...result,
      trigger: reason,
      deliveredNotifications: deliveredNotifications.length,
      syncedAt: new Date().toISOString(),
      ok: true,
    };

    lastSyncResult = enrichedResult;

    safeSend("sync:complete", enrichedResult);

    console.log(
      `[CHAI] Sync complete (${reason}). ` +
      `Candidates: ${result.totalCandidates ?? 0}, ` +
      `AI calls: ${result.newAiCalls ?? 0}, ` +
      `Notifications: ${deliveredNotifications.length}`
    );

    return enrichedResult;
  } catch (err) {
    const message = String(err?.message || err || "Unknown sync error");
    console.error(`[CHAI] Sync error (${reason}):`, message);
    safeSend("sync:error", message);

    return {
      ok: false,
      trigger: reason,
      error: message,
      syncedAt: new Date().toISOString(),
    };
  } finally {
    syncInProgress = false;
    safeSend("sync:status", { state: "idle", trigger: reason });
  }
}

app.whenReady().then(() => {
  if (process.platform === "win32") {
    app.setAppUserModelId("com.crossheating.chai");
  }

  createWindow();
  buildAppMenu();
  startBackgroundJobs();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on("before-quit", () => {
  stopBackgroundJobs();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    stopBackgroundJobs();
    app.quit();
  }
});

ipcMain.handle("chai:get-dashboard-items", async (_event, options = {}) => {
  return server.getDashboardItems(options);
});

ipcMain.handle("chai:get-email-body", async (_event, gmailId) => {
  return server.getEmailBodyById(gmailId);
});

ipcMain.handle("chai:get-settings", async () => {
  return server.loadSettings();
});

ipcMain.handle("chai:save-settings", async (_event, settings) => {
  return server.saveSettings(settings);
});

ipcMain.handle("chai:refresh-now", async () => {
  return runSync("manual");
});

ipcMain.handle("chai:get-suggestions", async () => {
  return server.loadSuggestions();
});

ipcMain.handle("chai:create-suggestion", async (_event, payload) => {
  return server.createSuggestion(payload);
});

ipcMain.handle("chai:approve-suggestion", async (_event, payload) => {
  return server.approveSuggestion(payload);
});

ipcMain.handle("chai:get-calendar-items", async (_event, options = {}) => {
  return server.getCalendarItems(options || {});
});

ipcMain.handle("chai:get-upcoming-events-data", async (_event, options = {}) => {
  if (typeof server.getUpcomingEventsData === "function") {
    return server.getUpcomingEventsData(options || {});
  }

  return server.getCalendarItems(options || {});
});

ipcMain.handle("chai:create-manual-calendar-event", async (_event, payload) => {
  return server.createManualCalendarEvent(payload);
});

ipcMain.handle("chai:update-calendar-event-alerts", async (_event, payload) => {
  return server.updateCalendarEventAlerts(payload);
});

ipcMain.handle("chai:complete-calendar-item", async (_event, payload) => {
  if (typeof server.completeCalendarItem !== "function") {
    throw new Error("completeCalendarItem is not available in server-core.");
  }
  return server.completeCalendarItem(payload);
});

ipcMain.handle("chai:dismiss-suggestion", async (_event, id) => {
  return server.dismissSuggestion(id);
});

ipcMain.handle("chai:delete-calendar-item", async (_event, payload) => {
  return server.deleteCalendarItem(payload);
});

ipcMain.handle("chai:get-unread-alert-items", async () => {
  return server.getUnreadAlertItems();
});

ipcMain.handle("chai:mark-notified", async (_event, gmailId, meta = {}) => {
  return server.markNotified(gmailId, meta);
});

ipcMain.handle("chai:get-pending-calendar-alerts", async () => {
  return server.getPendingCalendarAlerts();
});

ipcMain.handle("chai:mark-calendar-alert-fired", async (_event, eventId, alertId, occurrenceDate = null) => {
  return server.markCalendarAlertFired(eventId, alertId, occurrenceDate);
});

ipcMain.handle("chai:get-email-by-id", async (_event, gmailId) => {
  return server.getEmailById(gmailId);
});

ipcMain.handle("chai:reply-to-email", async (_event, payload) => {
  return server.replyToEmail(payload);
});

ipcMain.handle("chai:open-settings-window", async () => {
  openSettingsWindow();
  return { ok: true };
});

ipcMain.handle("chai:get-google-connection-status", async () => {
  return getGoogleConnectionStatus();
});

ipcMain.handle("chai:connect-google", async () => {
  const status = await connectGoogle();
  safeSend("google:connection-changed", status);
  return status;
});