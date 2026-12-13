import "dotenv/config";
import http from "node:http";
import express from "express";
import cors from "cors";
import path from "node:path";
import fs from "node:fs";
import pkg from "../package.json";
import { hasSuperusers } from "./db";
import { initDefaultCollections } from "./schema";
import { requestLoggerMiddleware, errorHandlerMiddleware } from "./logger";
import { authMiddleware, authRouter } from "./auth";
import { collectionsRouter } from "./crud";
import { hooksRouter } from "./hooksRouter";
import { initHooks, executeHooksRoute, loadAllHooks } from "./hooks";
import {
  ensurePlaywrightBrowsersEnv,
  restoreCustomPackagesOnStartup,
} from "./packages";
import { logsRouter } from "./logsRouter";
import { staticHostingMiddleware, initPublicDir, staticRouter } from "./static";
import { realtimeRouter, initWebSocketServer, initSocketIOServer } from "./events";
import { settingsRouter, backupsRouter } from "./settingsRouter";
import { rateLimitMiddleware } from "./settings";
import { setupAutoBackupScheduler } from "./backups";
import { filesRouter } from "./files";
import { appsRouter } from "./appsRouter";
import { terminalRouter, initTerminalServer } from "./terminal";
import { getAllSettings, onSettingsChange } from "./settings";

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 8090;

// Resolve upload and timeout configurations (from env or database settings)
const initialSettings = getAllSettings();

const initialMaxUploadSize =
  process.env.MAX_UPLOAD_SIZE ||
  process.env.MAX_BODY_SIZE ||
  (process.env.MAX_UPLOAD_SIZE_MB ? `${process.env.MAX_UPLOAD_SIZE_MB}mb` : null) ||
  `${initialSettings.uploads?.maxUploadSizeMb || 500}mb`;

const initialRequestTimeoutSec =
  Number(process.env.SERVER_TIMEOUT_SEC || process.env.REQUEST_TIMEOUT_SEC) ||
  (initialSettings.uploads?.requestTimeoutSec || 600);

const initialKeepAliveSec =
  Number(process.env.KEEP_ALIVE_TIMEOUT_SEC) ||
  (initialSettings.uploads?.keepAliveTimeoutSec || 120);

const initialHeadersTimeoutSec =
  Number(process.env.HEADERS_TIMEOUT_SEC) ||
  (initialSettings.uploads?.headersTimeoutSec || 125);

function applyServerTimeouts(reqSec: number, keepAliveSec: number, headersSec: number) {
  server.setTimeout(reqSec * 1000);
  server.requestTimeout = reqSec * 1000;
  server.keepAliveTimeout = keepAliveSec * 1000;
  server.headersTimeout = headersSec * 1000;
}

applyServerTimeouts(initialRequestTimeoutSec, initialKeepAliveSec, initialHeadersTimeoutSec);

// Reactively apply timeout adjustments when settings are modified via Admin Dashboard or API
onSettingsChange((settings) => {
  if (settings.uploads) {
    applyServerTimeouts(
      settings.uploads.requestTimeoutSec || 600,
      settings.uploads.keepAliveTimeoutSec || 120,
      settings.uploads.headersTimeoutSec || 125
    );
  }
});

// Initialize Socket.IO, WebSocket Realtime, and Terminal Servers
initSocketIOServer(server);
initWebSocketServer(server);
initTerminalServer(server);

// Initialize default collections, Playwright browser path, hooks engine, public directory & auto backup scheduler
ensurePlaywrightBrowsersEnv();
initDefaultCollections();
initHooks();
restoreCustomPackagesOnStartup(() => loadAllHooks());
initPublicDir();
setupAutoBackupScheduler();

// Standard Middlewares
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: initialMaxUploadSize }));
app.use(express.urlencoded({ extended: true, limit: initialMaxUploadSize }));
app.use(authMiddleware);
app.use(requestLoggerMiddleware);
app.use(rateLimitMiddleware);

// Dynamic Hooks Endpoints (AlsaBase _hooks)
app.use(executeHooksRoute);

// Health check & Server info
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    version: pkg.version || "1.0.0",
    timestamp: new Date().toISOString(),
    hasSuperuser: hasSuperusers(),
  });
});

// Mount Main API Routes
app.use("/api/auth", authRouter);
app.use("/api/collections", collectionsRouter);
app.use("/api/files", filesRouter);
app.use("/api/apps", appsRouter);
app.use("/api/hooks", hooksRouter);
app.use("/api/logs", logsRouter);
app.use("/api/static-files", staticRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/backups", backupsRouter);
app.use("/api/terminal", terminalRouter);
app.use("/api", realtimeRouter);

// Favicon handler
app.get(["/favicon.svg", "/favicon.ico"], (_req, res) => {
  const publicFavicon = path.resolve(process.cwd(), "public", "favicon.svg");
  const distFavicon = path.resolve(process.cwd(), "dist", "favicon.svg");
  if (fs.existsSync(publicFavicon)) {
    res.setHeader("Content-Type", "image/svg+xml");
    res.sendFile(publicFavicon);
  } else if (fs.existsSync(distFavicon)) {
    res.setHeader("Content-Type", "image/svg+xml");
    res.sendFile(distFavicon);
  } else {
    res.status(404).end();
  }
});

// 1. Serve Admin Dashboard (React Mantine UI) strictly at /_ and /_/*
const distPath = path.resolve(process.cwd(), "dist");
if (fs.existsSync(distPath)) {
  app.use("/_", express.static(distPath));
  app.get(["/_", /^\/_(\/.*)?$/], (_req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  });
} else {
  app.get(["/_", /^\/_(\/.*)?$/], (_req, res) => {
    res.redirect("http://localhost:5173/_/");
  });
}

// 2. Serve Static website files from ./_public directory at root /, /public, and /api/public
app.use("/public", staticHostingMiddleware());
app.use("/api/public", staticHostingMiddleware());
app.use("/", staticHostingMiddleware());

// Global Error Handler
app.use(errorHandlerMiddleware);

server.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`[AlsaBase] Server running on http://localhost:${PORT}`);
  console.log(`[AlsaBase] Admin Dashboard UI: http://localhost:${PORT}/_/`);
  console.log(
    `[AlsaBase] Static Site Hosting: http://localhost:${PORT}/ (from ./_public)`,
  );
  console.log(`[AlsaBase] API Base URL:        http://localhost:${PORT}/api/`);
  console.log(
    `[AlsaBase] Realtime Socket.IO:  http://localhost:${PORT}/api/socket.io`,
  );
  console.log(
    `[AlsaBase] Realtime WebSocket:  ws://localhost:${PORT}/api/realtime/ws`,
  );
  console.log(`=======================================================`);
});

export default app;
