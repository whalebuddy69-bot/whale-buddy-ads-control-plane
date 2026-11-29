import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { verifyLineSignature } from "./line.js";
import { BudgetGuardService } from "./service.js";
import { SqliteStore } from "./store.js";
import { TikTokClient } from "./tiktok.js";
import { CALLBACK_PATH as SHOP_CALLBACK_PATH, createShopCallbackHandler } from "./tiktok-shop-callback.js";
import { LineClient } from "./line.js";
import { creatorReadFromEnvironment } from "./creator-read.js";
import { creatorBudgetTestFromEnvironment } from "./creator-budget-test.js";
import { createCreatorWebPolicyHandler, isCreatorWebPolicyPath, resolveCreatorWebPolicyOptions } from "./creator-web-policy.js";
import {
  TelemetryError,
  telemetryCredentialIdFromHeaders,
  telemetryEnrollmentCodeHash,
  telemetryPayloadHash,
  validateTelemetryEnrollmentRequest,
  validateTelemetrySnapshot,
  verifyTelemetryRequest
} from "./telemetry.js";

const MAX_BODY_BYTES = 1_000_000;

function environmentFlag(environment, name, fallback = false) {
  const value = environment[name];
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

export function resolveRuntimeMode(environment = process.env) {
  // This bridge is observation only, even if an old mutation flag is present.
  const creatorReadEnabled = environmentFlag(environment, "CREATOR_READ_ENABLED", false);
  const controlPlaneOnly = creatorReadEnabled || environmentFlag(environment, "CONTROL_PLANE_ONLY", false);
  const chromeTelemetryEnabled = environmentFlag(environment, "CHROME_TELEMETRY_ENABLED", false);
  const telemetryAlertsEnabled = !creatorReadEnabled
    && environmentFlag(environment, "CHROME_TELEMETRY_ALERTS_ENABLED", false);
  if (telemetryAlertsEnabled && !chromeTelemetryEnabled) {
    throw new Error("CHROME_TELEMETRY_ALERTS_ENABLED requires CHROME_TELEMETRY_ENABLED=true");
  }
  if (telemetryAlertsEnabled && !controlPlaneOnly) {
    throw new Error("CHROME_TELEMETRY_ALERTS_ENABLED requires CONTROL_PLANE_ONLY=true");
  }
  return {
    controlPlaneOnly,
    telemetryAlertsEnabled,
    executionEnabled: controlPlaneOnly
      ? false
      : environmentFlag(environment, "EXECUTION_ENABLED", false),
    monitorEnabled: controlPlaneOnly
      ? false
      : environmentFlag(environment, "MONITOR_ENABLED", false),
    startupValidationEnabled: controlPlaneOnly
      ? false
      : environmentFlag(environment, "STARTUP_VALIDATION_ENABLED", true),
    adapters: {
      line: { enabled: true, source: "messaging-api" },
      ...(creatorReadEnabled ? { creatorApiRead: {
        enabled: true, source: "tiktok-creator-api",
        readOnly: true, status: "waiting-for-snapshot",
        budgetWriteEnabled: false, autoOptimizationEnabled: false
      } } : {}),
      tiktok: {
        enabled: !controlPlaneOnly,
        source: controlPlaneOnly ? null : "business-api"
      },
      chromeTelemetry: {
        enabled: chromeTelemetryEnabled,
        source: chromeTelemetryEnabled ? "signed-http-p256" : null,
        status: chromeTelemetryEnabled ? "waiting-for-snapshot" : "disabled"
      }
    }
  };
}

export function resolveTelemetryOptions(environment = process.env) {
  const maxClockSkewSeconds = Number(environment.CHROME_TELEMETRY_MAX_CLOCK_SKEW_SECONDS ?? 300);
  if (!Number.isInteger(maxClockSkewSeconds) || maxClockSkewSeconds < 30 || maxClockSkewSeconds > 900) {
    throw new Error("CHROME_TELEMETRY_MAX_CLOCK_SKEW_SECONDS must be an integer between 30 and 900");
  }
  return Object.freeze({ maxClockSkewSeconds });
}

export function requiredEnvironmentVariables(runtime) {
  const required = ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "ADMIN_API_KEY"];
  if (!runtime.controlPlaneOnly) required.push("TIKTOK_ACCESS_TOKEN");
  if (runtime.adapters.creatorApiRead?.enabled) required.push("CREATOR_READ_URL", "CREATOR_READ_BRIDGE_KEY");
  return required;
}

export function assertRuntimeCompatibility(config, runtime) {
  const chromeUiClients = config.clients
    .filter((client) => client.telemetry?.source === "chrome-ui")
    .map((client) => client.id);
  if (!runtime.controlPlaneOnly && chromeUiClients.length > 0) {
    throw new Error(
      `chrome-ui telemetry ingestion cannot drive TikTok runtime monitoring; set CONTROL_PLANE_ONLY=true for clients: ${chromeUiClients.join(", ")}`
    );
  }
  if (runtime.adapters.chromeTelemetry.enabled && chromeUiClients.length === 0) {
    throw new Error("CHROME_TELEMETRY_ENABLED requires at least one client with telemetry.source=chrome-ui");
  }
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function telemetryHttpStatus(error) {
  if (error instanceof TelemetryError) return error.status;
  if (["TELEMETRY_REPLAY", "TELEMETRY_SNAPSHOT_CONFLICT"].includes(error?.code)) return 409;
  if (error?.code === "TELEMETRY_CREDENTIAL_REVOKED") return 401;
  if (error?.code === "INVALID_REQUEST") return 400;
  return null;
}

function telemetryHealth({ runtimeStatus, config, store, now }) {
  const adapter = runtimeStatus.adapters.chromeTelemetry;
  if (!adapter.enabled) return adapter;
  const clients = (config?.clients ?? []).filter((client) => client.telemetry?.source === "chrome-ui");
  const latest = store.listLatestTelemetry({ limit: 1000 });
  const latestByClient = new Map(latest.map((snapshot) => [snapshot.clientId, snapshot]));
  const nowMilliseconds = new Date(now).getTime();
  let freshClients = 0;
  let staleClients = 0;
  let reportingClients = 0;
  let latestObservedAt = null;
  for (const client of clients) {
    const snapshot = latestByClient.get(client.id);
    if (!snapshot) continue;
    reportingClients += 1;
    if (latestObservedAt === null || snapshot.observedAt > latestObservedAt) {
      latestObservedAt = snapshot.observedAt;
    }
    const age = nowMilliseconds - Date.parse(snapshot.observedAt);
    if (age <= client.telemetry.maxSnapshotAgeSeconds * 1000) freshClients += 1;
    else staleClients += 1;
  }
  const status = reportingClients === 0
    ? "waiting-for-snapshot"
    : staleClients > 0 || freshClients < clients.length
      ? "degraded"
      : "healthy";
  return {
    ...adapter,
    status,
    configuredClients: clients.length,
    reportingClients,
    freshClients,
    staleClients,
    latestObservedAt
  };
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error("request body too large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function adminAuthorized(request, expectedKey) {
  if (!expectedKey) return false;
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const supplied = header.slice(7);
  const suppliedHash = crypto.createHash("sha256").update(supplied).digest();
  const expectedHash = crypto.createHash("sha256").update(expectedKey).digest();
  return crypto.timingSafeEqual(suppliedHash, expectedHash);
}

export function lineWebhookHttpStatus(results) {
  return (results ?? []).some((result) => ["FAILED", "IN_PROGRESS"].includes(result?.status)) ? 500 : 200;
}

export function createHttpServer({
  service,
  store,
  channelSecret,
  adminApiKey,
  runtime,
  config = { clients: [] },
  telemetryOptions = { maxClockSkewSeconds: 300 },
  creatorWebPolicyOptions = {},
  clock = () => new Date(),
  logger = console
}) {
  const adminRateWindows = new Map();
  const enrollmentRateWindows = new Map();
  const runtimeStatus = runtime ?? {
    controlPlaneOnly: false,
    telemetryAlertsEnabled: false,
    executionEnabled: Boolean(service.executionEnabled),
    monitorEnabled: false,
    startupValidationEnabled: false,
    adapters: {
      line: { enabled: true, source: "messaging-api" },
      tiktok: { enabled: true, source: "business-api" },
      chromeTelemetry: { enabled: false, source: null, status: "disabled" }
    }
  };
  const shopCallback = createShopCallbackHandler();
  const creatorWebPolicy = createCreatorWebPolicyHandler({ ...creatorWebPolicyOptions, store, clock,
    resolveAutoLineRecipient: (clientId) => service.creatorWebAutoLineRecipient?.(clientId) ?? null,
    resolvePpanOwnerDigest: () => service.creatorWebPpanOwnerDigest?.() ?? null,
    readLineHealth: () => service.creatorLineHealth?.() ?? null });
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === SHOP_CALLBACK_PATH) {
      return shopCallback(request, response);
    }
    try {
      if (isCreatorWebPolicyPath(url.pathname)) return await creatorWebPolicy(request, response, url.pathname);

      if (request.method === "GET" && url.pathname === "/health") {
        const adapters = {
          ...runtimeStatus.adapters,
          chromeTelemetry: telemetryHealth({ runtimeStatus, config, store, now: clock() }),
          ...(runtimeStatus.adapters.creatorApiRead?.enabled ? {
            creatorApiRead: typeof service.creatorReadHealth === "function"
              ? service.creatorReadHealth()
              : runtimeStatus.adapters.creatorApiRead
          } : {})
        };
        if (typeof service.creatorBudgetTestHealth === "function") {
          adapters.creatorBudgetTest = service.creatorBudgetTestHealth();
        }
        if (typeof service.creatorBudgetPreviewHealth === "function") {
          adapters.creatorBudgetPreview = service.creatorBudgetPreviewHealth();
        }
        if (typeof service.creatorWebLineUpdatesHealth === "function") {
          adapters.creatorWebLineUpdates = { enabled: service.creatorWebLineUpdatesHealth()?.enabled === true };
        }
        return jsonResponse(response, 200, {
          ok: true,
          service: "live-gmv-max-guard",
          controlPlaneOnly: runtimeStatus.controlPlaneOnly,
          telemetryAlertsEnabled: runtimeStatus.telemetryAlertsEnabled,
          executionEnabled: runtimeStatus.executionEnabled,
          monitorEnabled: runtimeStatus.monitorEnabled,
          lineControls: {
            enabled: config.clients.some((client) => client.lineControl?.enabled === true),
            configuredClients: config.clients.filter((client) => client.lineControl?.enabled === true).length,
            writeMode: "dry-run",
            autoBoostClients: config.clients.filter(
              (client) => client.lineControl?.enabled === true
                && client.lineControl?.autoBoost?.enabled === true
            ).length,
            autoBoostWriteMode: "dry-run"
          },
          adapters
        });
      }

      if (request.method === "POST" && url.pathname === "/webhooks/line") {
        const rawBody = await readBody(request);
        if (!verifyLineSignature(rawBody, request.headers["x-line-signature"], channelSecret)) {
          return jsonResponse(response, 401, { ok: false, error: "invalid LINE signature" });
        }
        let payload;
        try {
          payload = JSON.parse(rawBody.toString("utf8"));
        } catch {
          return jsonResponse(response, 400, { ok: false, error: "invalid JSON" });
        }
        const results = await service.handleLineEvents(payload.events);
        const status = lineWebhookHttpStatus(results);
        return jsonResponse(response, status, { ok: status === 200, results });
      }

      if (request.method === "POST" && url.pathname === "/telemetry/chrome/enroll") {
        if (!runtimeStatus.adapters.chromeTelemetry.enabled) {
          return jsonResponse(response, 503, { ok: false, error: "TELEMETRY_DISABLED" });
        }
        const remote = request.socket.remoteAddress ?? "unknown";
        const nowMilliseconds = new Date(clock()).getTime();
        const bucket = enrollmentRateWindows.get(remote);
        if (!bucket || nowMilliseconds - bucket.startedAt >= 60_000) {
          enrollmentRateWindows.set(remote, { startedAt: nowMilliseconds, count: 1 });
        } else {
          bucket.count += 1;
          if (bucket.count > 20) return jsonResponse(response, 429, { ok: false, error: "rate_limited" });
        }
        const rawBody = await readBody(request);
        const input = validateTelemetryEnrollmentRequest(JSON.parse(rawBody.toString("utf8")));
        let credential;
        try {
          credential = store.consumeTelemetryEnrollment({
            clientId: input.clientId,
            codeHash: telemetryEnrollmentCodeHash(input.enrollmentCode),
            installationId: input.installationId,
            publicKeyJwk: input.publicKeyJwk,
            consumedAt: clock()
          });
        } catch (error) {
          if (error?.code === "TELEMETRY_ENROLLMENT_INVALID") {
            return jsonResponse(response, 401, {
              ok: false,
              error: "TELEMETRY_ENROLLMENT_INVALID",
              message: "Enrollment code is invalid or expired"
            });
          }
          throw error;
        }
        return jsonResponse(response, 201, {
          ok: true,
          credentialId: credential.credentialId,
          clientId: credential.clientId,
          binding: {
            browserProfile: credential.browserProfile,
            tabGroup: credential.tabGroup,
            businessCenterId: credential.businessCenterId,
            sellerMode: credential.sellerMode,
            pageType: credential.pageType
          }
        });
      }

      if (request.method === "POST" && url.pathname === "/telemetry/chrome/snapshots") {
        if (!runtimeStatus.adapters.chromeTelemetry.enabled) {
          return jsonResponse(response, 503, { ok: false, error: "TELEMETRY_DISABLED" });
        }
        const rawBody = await readBody(request);
        const credentialId = telemetryCredentialIdFromHeaders(request.headers);
        const credential = credentialId ? store.getTelemetryCredential(credentialId) : null;
        const auth = verifyTelemetryRequest({
          rawBody,
          headers: request.headers,
          credential,
          now: clock(),
          maxClockSkewSeconds: telemetryOptions.maxClockSkewSeconds
        });
        const snapshot = validateTelemetrySnapshot(JSON.parse(rawBody.toString("utf8")), {
          config,
          credential,
          now: clock(),
          maxFutureSkewSeconds: telemetryOptions.maxClockSkewSeconds
        });
        const receivedAt = new Date(clock());
        const recorded = store.recordTelemetrySnapshot({
          snapshot,
          credentialId: auth.credentialId,
          nonce: auth.nonce,
          payloadHash: telemetryPayloadHash(rawBody),
          receivedAt,
          pruneNoncesBefore: new Date(
            receivedAt.getTime() - (telemetryOptions.maxClockSkewSeconds * 2 + 60) * 1000
          )
        });
        return jsonResponse(response, recorded.duplicate ? 200 : 202, {
          ok: true,
          accepted: true,
          duplicate: recorded.duplicate,
          latest: recorded.latest,
          snapshotId: recorded.snapshot.snapshotId,
          observedAt: recorded.snapshot.observedAt
        });
      }

      if (url.pathname.startsWith("/admin/")) {
        const remote = request.socket.remoteAddress ?? "unknown";
        const now = Date.now();
        const bucket = adminRateWindows.get(remote);
        if (!bucket || now - bucket.startedAt >= 60_000) {
          adminRateWindows.set(remote, { startedAt: now, count: 1 });
        } else {
          bucket.count += 1;
          if (bucket.count > 60) return jsonResponse(response, 429, { ok: false, error: "rate_limited" });
        }
        if (!adminAuthorized(request, adminApiKey)) {
          return jsonResponse(response, 401, { ok: false, error: "unauthorized" });
        }
      }

      if (request.method === "GET" && url.pathname === "/admin/creator-read") {
        return jsonResponse(response, 200, {
          ok: true,
          adapter: typeof service.creatorReadHealth === "function" ? service.creatorReadHealth() : null,
          observation: service.creatorRead?.getReadSnapshot("punpan_020") ?? null
        });
      }

      if (request.method === "POST" && url.pathname === "/admin/creator-read/refresh") {
        const result = typeof service.refreshCreatorRead === "function"
          ? await service.refreshCreatorRead() : { ok: false, code: "CREATOR_READ_DISABLED" };
        return jsonResponse(response, result.ok ? 200 : 503, result);
      }

      if (request.method === "POST" && url.pathname === "/admin/poll") {
        if (runtimeStatus.controlPlaneOnly) {
          return jsonResponse(response, 503, {
            ok: false,
            error: "CONTROL_PLANE_ONLY",
            message: "Polling is unavailable until a supported telemetry adapter is configured"
          });
        }
        store.appendAuditEvent({ eventType: "ADMIN_POLL_REQUESTED", actorType: "ADMIN", occurredAt: new Date(), details: {} });
        const outcomes = await service.pollOnce();
        return jsonResponse(response, 200, { ok: true, outcomes });
      }

      if (request.method === "POST" && url.pathname === "/admin/line-pairings") {
        const rawBody = await readBody(request);
        const input = JSON.parse(rawBody.toString("utf8"));
        const pairing = service.createLinePairing({
          clientId: String(input.clientId ?? ""),
          ttlMinutes: input.ttlMinutes == null ? 10 : Number(input.ttlMinutes)
        });
        return jsonResponse(response, 201, {
          ok: true,
          clientId: pairing.clientId,
          command: pairing.command,
          expiresAt: pairing.expiresAt
        });
      }

      if (request.method === "POST" && url.pathname === "/admin/line-approvers/revoke") {
        const rawBody = await readBody(request);
        const input = JSON.parse(rawBody.toString("utf8"));
        const clientId = typeof input.clientId === "string" ? input.clientId.trim() : "";
        const lineUserId = typeof input.lineUserId === "string" ? input.lineUserId.trim() : "";
        if (!clientId || !lineUserId) {
          return jsonResponse(response, 400, {
            ok: false,
            error: "INVALID_REQUEST",
            message: "clientId and lineUserId must be non-empty strings"
          });
        }
        const client = config.clients.find((candidate) => candidate.id === clientId);
        if (!client) {
          return jsonResponse(response, 404, { ok: false, error: "CLIENT_NOT_FOUND" });
        }
        if ((client.lineApproverUserIds ?? []).includes(lineUserId)) {
          return jsonResponse(response, 409, {
            ok: false,
            error: "CONFIGURED_LINE_APPROVER",
            message: "This LINE approver is configured in the client policy and cannot be revoked in the database"
          });
        }
        let revocation;
        try {
          revocation = store.revokeLineApprover({ clientId, lineUserId, revokedAt: clock() });
        } catch (error) {
          if (error?.code === "LINE_APPROVER_NOT_FOUND") {
            return jsonResponse(response, 404, { ok: false, error: error.code, message: error.message });
          }
          throw error;
        }
        return jsonResponse(response, 200, { ok: true, revocation });
      }

      if (request.method === "POST" && url.pathname === "/admin/telemetry/enrollments") {
        if (!runtimeStatus.adapters.chromeTelemetry.enabled) {
          return jsonResponse(response, 503, { ok: false, error: "TELEMETRY_DISABLED" });
        }
        const rawBody = await readBody(request);
        const input = JSON.parse(rawBody.toString("utf8"));
        const clientId = String(input.clientId ?? "");
        const client = config.clients.find((candidate) =>
          candidate.id === clientId && candidate.telemetry?.source === "chrome-ui"
        );
        if (!client) {
          return jsonResponse(response, 404, { ok: false, error: "TELEMETRY_CLIENT_NOT_FOUND" });
        }
        const ttlMinutes = input.ttlMinutes == null ? 10 : Number(input.ttlMinutes);
        if (!Number.isInteger(ttlMinutes) || ttlMinutes < 2 || ttlMinutes > 60) {
          return jsonResponse(response, 400, {
            ok: false,
            error: "INVALID_REQUEST",
            message: "ttlMinutes must be an integer between 2 and 60"
          });
        }
        const enrollmentCode = crypto.randomBytes(32).toString("base64url");
        const createdAt = new Date(clock());
        const enrollment = store.createTelemetryEnrollment({
          clientId,
          codeHash: telemetryEnrollmentCodeHash(enrollmentCode),
          browserProfile: client.telemetry.browserProfile,
          tabGroup: client.telemetry.tabGroup,
          businessCenterId: client.telemetry.businessCenterId,
          sellerMode: client.telemetry.sellerMode,
          pageType: client.telemetry.pageType,
          createdAt,
          expiresAt: new Date(createdAt.getTime() + ttlMinutes * 60_000)
        });
        return jsonResponse(response, 201, {
          ok: true,
          enrollmentId: enrollment.enrollmentId,
          clientId,
          enrollmentCode,
          expiresAt: enrollment.expiresAt,
          binding: {
            browserProfile: enrollment.browserProfile,
            tabGroup: enrollment.tabGroup,
            businessCenterId: enrollment.businessCenterId,
            sellerMode: enrollment.sellerMode,
            pageType: enrollment.pageType
          }
        });
      }

      if (request.method === "GET" && url.pathname === "/admin/telemetry/latest") {
        const clientId = url.searchParams.get("clientId") ?? undefined;
        const limitText = url.searchParams.get("limit");
        const limit = limitText == null ? 100 : Number(limitText);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          return jsonResponse(response, 400, { ok: false, error: "INVALID_REQUEST" });
        }
        if (clientId !== undefined && !config.clients.some((client) => client.id === clientId)) {
          return jsonResponse(response, 404, { ok: false, error: "TELEMETRY_CLIENT_NOT_FOUND" });
        }
        const snapshots = store.listLatestTelemetry({ clientId, limit });
        store.appendAuditEvent({
          eventType: "CHROME_TELEMETRY_ADMIN_READ",
          actorType: "ADMIN",
          occurredAt: clock(),
          details: { clientId: clientId ?? null, resultCount: snapshots.length }
        });
        return jsonResponse(response, 200, {
          ok: true,
          snapshots: snapshots.map((snapshot) => ({
            ...snapshot,
            spendRatio: snapshot.costMinor / snapshot.dailyBudgetMinor
          }))
        });
      }

      if (request.method === "POST" && url.pathname === "/admin/requests") {
        if (runtimeStatus.controlPlaneOnly) {
          return jsonResponse(response, 503, {
            ok: false,
            error: "CONTROL_PLANE_ONLY",
            message: "Budget requests are unavailable until a supported TikTok execution adapter is configured"
          });
        }
        const rawBody = await readBody(request);
        const input = JSON.parse(rawBody.toString("utf8"));
        const requestRecord = await service.createManualRequest({
          advertiserId: String(input.advertiserId ?? ""),
          campaignId: String(input.campaignId ?? ""),
          proposedBudget: Number(input.proposedBudget)
        });
        store.appendAuditEvent({
          requestId: requestRecord.id,
          eventType: "ADMIN_REQUEST_CREATED",
          actorType: "ADMIN",
          occurredAt: new Date(),
          details: {}
        });
        return jsonResponse(response, 201, { ok: true, requestId: requestRecord.id, state: requestRecord.state, expiresAt: requestRecord.expiresAt });
      }

      const requestMatch = request.method === "GET" && url.pathname.match(/^\/admin\/requests\/([a-zA-Z0-9_-]+)$/);
      if (requestMatch) {
        const record = store.getBudgetRequest(requestMatch[1]);
        if (!record) return jsonResponse(response, 404, { ok: false, error: "not found" });
        store.appendAuditEvent({
          requestId: record.id,
          eventType: "ADMIN_REQUEST_READ",
          actorType: "ADMIN",
          occurredAt: new Date(),
          details: {}
        });
        return jsonResponse(response, 200, { ok: true, request: record, audit: store.listAuditEvents({ requestId: record.id }) });
      }

      return jsonResponse(response, 404, { ok: false, error: "not found" });
    } catch (error) {
      const status = error.status ?? telemetryHttpStatus(error) ?? (error instanceof SyntaxError ? 400 : 500);
      logger.error("http error", { method: request.method, path: url.pathname, status, code: error.code, message: error.message });
      return jsonResponse(response, status, { ok: false, error: error.code ?? "internal_error", message: status < 500 ? error.message : "Internal error" });
    }
  });
}

export async function runNotificationCycle({ service, telemetryAlertsEnabled = false } = {}) {
  if (typeof service.processScheduledLineControls === "function") {
    await service.processScheduledLineControls({
      autoBoostLimit: 40,
      reportLimit: 100,
      couponLimit: 20
    });
  }
  if (telemetryAlertsEnabled) {
    await service.processLatestTelemetryDryRunAlerts({ limit: 100 });
  }
  await service.recoverLineWebhookEvents({ maxEvents: 20 });
  await service.retryPendingAlerts({ limit: 100 });
  await service.retryPendingResults({ limit: 1000 });
}

export async function startFromEnvironment() {
  const runtime = resolveRuntimeMode(process.env);
  const telemetryOptions = resolveTelemetryOptions(process.env);
  const required = requiredEnvironmentVariables(runtime);
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  if (process.env.ADMIN_API_KEY.length < 43) {
    throw new Error("ADMIN_API_KEY must contain at least 32 random bytes (43+ base64url characters)");
  }

  const config = loadConfig();
  assertRuntimeCompatibility(config, runtime);
  const databasePath = path.resolve(process.env.DATABASE_PATH ?? "./data/gmv-max.sqlite");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  const store = new SqliteStore(databasePath);
  fs.chmodSync(databasePath, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const sqliteSidecar = `${databasePath}${suffix}`;
    if (fs.existsSync(sqliteSidecar)) fs.chmodSync(sqliteSidecar, 0o600);
  }
  const line = new LineClient({ accessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN });
  const creatorRead = creatorReadFromEnvironment(process.env);
  if (creatorRead) {
    store.ensureCreatorPolicy({ clientId: "punpan_020", now: new Date() });
    store.ensureAllmars77CreatorWebPolicy({ now: new Date() });
  }
  const tiktok = runtime.adapters.tiktok.enabled
    ? new TikTokClient({
        accessToken: process.env.TIKTOK_ACCESS_TOKEN,
        baseUrl: process.env.TIKTOK_API_BASE_URL
      })
    : null;
  const service = new BudgetGuardService({
    config,
    store,
    line,
    tiktok,
    executionEnabled: runtime.executionEnabled,
    telemetryAlertsEnabled: runtime.telemetryAlertsEnabled,
    creatorRead,
    creatorWebLineUpdatesEnabled: process.env.CREATOR_WEB_LINE_UPDATES_ENABLED === "true",
    creatorWebIndependentLineWorker: true,
    creatorWebSrihiwLineSharedOwnerSha256: process.env.CREATOR_WEB_SRIHIW_LINE_SHARED_OWNER_SHA256,
    creatorWebNnshop5719LineSharedOwnerSha256: process.env.CREATOR_WEB_NNSHOP5719_LINE_SHARED_OWNER_SHA256,
    creatorWebAshopbythetaLineSharedOwnerSha256: process.env.CREATOR_WEB_ASHOPBYTHETA_LINE_SHARED_OWNER_SHA256,
    creatorWebMyushop4LineSharedOwnerSha256: process.env.CREATOR_WEB_MYUSHOP4_LINE_SHARED_OWNER_SHA256,
    creatorWebBubpaShop189LineSharedOwnerSha256: process.env.CREATOR_WEB_BUBPA_SHOP189_LINE_SHARED_OWNER_SHA256,
    creatorWebKoolkool888LineSharedOwnerSha256: process.env.CREATOR_WEB_KOOLKOOL888_LINE_SHARED_OWNER_SHA256,
    creatorWebBoomkanLineSharedOwnerSha256: process.env.CREATOR_WEB_BOOMKAN_LINE_SHARED_OWNER_SHA256,
    creatorWebLuckyandrich59LineSharedOwnerSha256: process.env.CREATOR_WEB_LUCKYANDRICH59_LINE_SHARED_OWNER_SHA256,
    creatorWebAllmars77LineSharedOwnerSha256: process.env.CREATOR_WEB_ALLMARS77_LINE_SHARED_OWNER_SHA256,
    creatorWebAshopbythetaLineUseSrihiwOwner: process.env.CREATOR_WEB_ASHOPBYTHETA_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebMyushop4LineUseSrihiwOwner: process.env.CREATOR_WEB_MYUSHOP4_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebBubpaShop189LineUseSrihiwOwner: process.env.CREATOR_WEB_BUBPA_SHOP189_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebKoolkool888LineUseSrihiwOwner: process.env.CREATOR_WEB_KOOLKOOL888_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebBoomkanLineUseSrihiwOwner: process.env.CREATOR_WEB_BOOMKAN_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebLuckyandrich59LineUseSrihiwOwner: process.env.CREATOR_WEB_LUCKYANDRICH59_LINE_USE_SRIHIW_OWNER === "true",
    creatorWebAllmars77LineUseSrihiwOwner: process.env.CREATOR_WEB_ALLMARS77_LINE_USE_SRIHIW_OWNER === "true",
    creatorLineCapWriteDisabled: process.env.CREATOR_LINE_CAP_WRITE_DISABLED === "true",
    creatorLineWebsiteOnly: process.env.CREATOR_LINE_WEBSITE_ONLY === "true"
  });
  // This isolated worker never changes the legacy execution/Auto flags.
  // Invalid/missing permission must leave LINE and the read bridge available.
  try {
    if (process.env.CREATOR_BUDGET_TEST_ENABLED === "true" && !creatorRead) {
      throw new Error("CREATOR_READ_REQUIRED");
    }
    if (process.env.CREATOR_BUDGET_TEST_ENABLED === "true") {
      const policy = store.getCreatorPolicy({ clientId: "punpan_020" });
      const owners = store.listLineApprovers({ clientId: "punpan_020" }).filter((owner) => owner.active);
      if (owners.length !== 1 || !policy || policy.revision !== 1 || policy.capMinor !== 1_000_000
        || policy.mode !== "AUTO_PENDING_TEST" || policy.executionEnabled !== false
        || policy.thresholdBps !== 8000 || policy.increaseBps !== 2000) {
        throw new Error("CREATOR_POLICY_OR_OWNER_UNVERIFIED");
      }
    }
    service.creatorBudgetTest = creatorBudgetTestFromEnvironment(process.env, {
      store,
      snapshot: (clientId) => creatorRead.getReadSnapshot(clientId),
      notify: (result) => service.notifyCreatorBudgetTestResult(result)
    });
  } catch {
    service.creatorBudgetTest = { health: () => ({ enabled: false, status: "blocked", reason: "CONFIGURATION_UNVERIFIED" }) };
    console.warn(JSON.stringify({ event: "creator_budget_test_blocked", code: "CONFIGURATION_UNVERIFIED" }));
  }
  const server = createHttpServer({
    service,
    store,
    channelSecret: process.env.LINE_CHANNEL_SECRET,
    adminApiKey: process.env.ADMIN_API_KEY,
    runtime,
    config,
    telemetryOptions,
    creatorWebPolicyOptions: resolveCreatorWebPolicyOptions(process.env, {
      controlPlaneOnly: runtime.controlPlaneOnly,
      creatorReadEnabled: Boolean(creatorRead)
    })
  });

  if (!runtime.controlPlaneOnly) {
    if (runtime.startupValidationEnabled) {
      await service.validateConfiguredAccess();
    }
    await service.recoverExecutingRequests();
  }
  let mutationWorkerBusy = false;
  const runExecutionWorker = async () => {
    if (mutationWorkerBusy) return;
    mutationWorkerBusy = true;
    try {
      await service.processExecutionJobs({ maxJobs: 10 });
    } catch (error) {
      console.error(JSON.stringify({ event: "execution_worker_error", code: error?.code, message: error?.message }));
    } finally {
      mutationWorkerBusy = false;
    }
  };
  let executionWorkerTimer;
  if (!runtime.controlPlaneOnly) {
    executionWorkerTimer = setInterval(runExecutionWorker, 2_000);
    executionWorkerTimer.unref();
  }

  const runReconciliation = async () => {
    if (mutationWorkerBusy) return;
    mutationWorkerBusy = true;
    try {
      await service.recoverExecutingRequests();
    } catch (error) {
      console.error(JSON.stringify({ event: "reconciliation_error", code: error?.code, message: error?.message }));
    } finally {
      mutationWorkerBusy = false;
    }
  };
  let reconciliationTimer;
  if (!runtime.controlPlaneOnly) {
    reconciliationTimer = setInterval(runReconciliation, 15_000);
    reconciliationTimer.unref();
  }

  let notificationWorkerBusy = false;
  const runNotificationWorker = async () => {
    if (notificationWorkerBusy) return;
    notificationWorkerBusy = true;
    try {
      await runNotificationCycle({ service, telemetryAlertsEnabled: runtime.telemetryAlertsEnabled });
    } catch (error) {
      console.error(JSON.stringify({ event: "notification_worker_error", code: error?.code, message: error?.message }));
    } finally {
      notificationWorkerBusy = false;
    }
  };
  const notificationWorkerTimer = setInterval(runNotificationWorker, 10_000);
  notificationWorkerTimer.unref();
  // A slow legacy report/webhook cycle cannot block the Creator outbox.
  let creatorLineRun = null;
  const runCreatorLineWorker = () => {
    if (creatorLineRun || !service.creatorWebLineUpdatesEnabled) return;
    creatorLineRun = service.processCreatorWebLineUpdates().catch(() => {
      console.warn(JSON.stringify({ event: 'creator_web_line_update', status: 'UNAVAILABLE', errorCode: 'LINE_WORKER_UNAVAILABLE' }));
    }).finally(() => { creatorLineRun = null; });
  };
  const creatorLineWorkerTimer = setInterval(runCreatorLineWorker, 10_000);
  creatorLineWorkerTimer.unref();
  let creatorReadBusy = false;
  const runCreatorRead = async () => {
    if (creatorReadBusy) return;
    creatorReadBusy = true;
    try {
      // Watch is independent of TikTok snapshot success and can report a Railway outage.
      const [snapshot, watch] = await Promise.allSettled([service.refreshCreatorRead(), service.processPpanAutoWatch()]);
      if (watch.status === "rejected") console.warn(JSON.stringify({ event: "creator_ppan_auto_watch", status: "WORKER_UNAVAILABLE" }));
      if (snapshot.status === "rejected") throw new Error("CREATOR_READ_UNAVAILABLE");
      if (!snapshot.value.ok) console.warn(JSON.stringify({ event: "creator_read_unavailable", code: snapshot.value.code }));
      else await service.processCreatorBudgetPreview();
    } catch {
      console.warn(JSON.stringify({ event: "creator_budget_preview", status: "WORKER_UNAVAILABLE", mode: "dry-run" }));
    } finally {
      creatorReadBusy = false;
    }
  };
  let creatorReadTimer;
  if (creatorRead) {
    creatorReadTimer = setInterval(runCreatorRead, 60_000);
    creatorReadTimer.unref();
  }
  const runCreatorBudgetTest = async () => {
    if (typeof service.creatorBudgetTest?.tick !== "function") return;
    try { await service.creatorBudgetTest.tick(); }
    catch { console.warn(JSON.stringify({ event: "creator_budget_test_blocked", code: "WORKER_UNAVAILABLE" })); }
  };
  let creatorBudgetTestTimer;
  if (typeof service.creatorBudgetTest?.tick === "function") {
    creatorBudgetTestTimer = setInterval(runCreatorBudgetTest, 60_000);
    creatorBudgetTestTimer.unref();
  }
  let monitorBusy = false;
  let monitorTimer;
  if (runtime.monitorEnabled) {
    const runMonitor = async () => {
      if (monitorBusy) return;
      monitorBusy = true;
      try {
        await service.pollOnce();
      } finally {
        monitorBusy = false;
      }
    };
    await runMonitor();
    monitorTimer = setInterval(runMonitor, config.pollIntervalSeconds * 1000);
    monitorTimer.unref();
  }

  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  console.log(JSON.stringify({
    event: "server_started",
    host,
    port,
    controlPlaneOnly: runtime.controlPlaneOnly,
    telemetryAlertsEnabled: runtime.telemetryAlertsEnabled,
    monitorEnabled: Boolean(monitorTimer),
    executionEnabled: service.executionEnabled,
    adapters: runtime.adapters
  }));
  if (!runtime.controlPlaneOnly) setImmediate(runExecutionWorker);
  if (creatorRead) setImmediate(runCreatorRead);
  if (creatorBudgetTestTimer) setImmediate(runCreatorBudgetTest);
  setImmediate(runNotificationWorker);
  setImmediate(runCreatorLineWorker);

  const shutdown = () => {
    if (monitorTimer) clearInterval(monitorTimer);
    if (executionWorkerTimer) clearInterval(executionWorkerTimer);
    if (reconciliationTimer) clearInterval(reconciliationTimer);
    if (creatorReadTimer) clearInterval(creatorReadTimer);
    if (creatorBudgetTestTimer) clearInterval(creatorBudgetTestTimer);
    clearInterval(notificationWorkerTimer);
    clearInterval(creatorLineWorkerTimer);
    server.close(async () => {
      if (creatorLineRun) await Promise.race([creatorLineRun, new Promise(resolve => setTimeout(resolve, 5000))]);
      store.close();
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { server, service, store, runtime };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startFromEnvironment().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
