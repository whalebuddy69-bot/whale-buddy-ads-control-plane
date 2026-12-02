import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  DomainError,
  beginBudgetExecution,
  cancelBudgetRequest as cancelDomainRequest,
  expireBudgetRequest as expireDomainRequest,
  failBudgetRequest as failDomainRequest,
  hydrateBudgetRequest,
  submitBudgetAmount as submitDomainAmount,
  succeedBudgetRequest as succeedDomainRequest,
} from './domain.js';
import {
  ALLMARS77_CREATOR_POLICY_CLIENT,
  ALLMARS77_INITIAL_CAP_MINOR,
  assertCreatorCapMinor,
  assertCreatorPolicyClient,
  assertCreatorWebPolicyClient,
  BUBPA_SHOP189_CREATOR_POLICY_CLIENT,
  CREATOR_CAP_TTL_MS,
  CREATOR_POLICY_DEFAULTS,
  MYUSHOP4_CREATOR_POLICY_CLIENT,
  creatorCapChangeNonce,
} from './creator-policy.js';
import {
  autoLineBackoffMs, creatorAutoLineMessage, CREATOR_AUTO_LINE_CLAIM_MS, CREATOR_AUTO_LINE_RETRY_WINDOW_MS,
  creatorCheckFailureLineMessage, creatorCheckFailureRetryKey, parseCreatorCheckFailureAlert, parseCreatorWebAutoBudget,
  validCreatorCheckFailureIncidentId, validCreatorLineRecipient,
} from './creator-web-auto-line.js';
import { PPAN_AUTO_WATCH_RECENT_MS, PPAN_AUTO_WATCH_STALE_MS, validPpanAutoWatchAlert } from './ppan-auto-watch.js';
import { isCreatorLineErrorCode } from './creator-line-health.js';

const WEBHOOK_STATUSES = new Set(['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED']);
const AUTO_BOOST_TERMINAL_STATUSES = new Set([
  'DRY_RUN_COMPLETED',
  'OUTCOME_UNKNOWN',
  'SKIPPED',
  'FAILED',
]);
const DEFAULT_WEBHOOK_LEASE_MS = 120_000;
const MAX_WEBHOOK_LEASE_MS = 15 * 60_000;
const CREATOR_PREVIEW_KEY = /^cbp_[a-f0-9]{64}$/;
const CREATOR_PREVIEW_RETENTION_MS = 7 * 24 * 60 * 60_000;
const CREATOR_WEB_LEASE_MS = 60_000;
const CREATOR_WEB_CAMPAIGN_ID = /^[1-9][0-9]{9,24}$/;
const CREATOR_WEB_HELD_INDEX = 'creator_web_policy_one_held_lease';
const CREATOR_WEB_HELD_INDEX_V1 = `CREATE UNIQUE INDEX ${CREATOR_WEB_HELD_INDEX}
  ON creator_web_policy_leases(client_id) WHERE outcome IS NULL OR outcome = 'OUTCOME_UNKNOWN'`;
const CREATOR_WEB_HELD_INDEX_V2 = `CREATE UNIQUE INDEX ${CREATOR_WEB_HELD_INDEX}
  ON creator_web_policy_leases(client_id) WHERE (outcome IS NULL OR outcome = 'OUTCOME_UNKNOWN') AND quarantined_by_recovery_id IS NULL`;
const MYUSHOP4_RECOVERY_TABLE = 'creator_web_myushop4_unknown_recoveries';
const MYUSHOP4_RECOVERY_COLUMN = 'myushop4_quarantined_by_recovery_id';
const MYUSHOP4_RECOVERY_OLD_OPERATION = '8841611d-cd8c-4169-9015-20585c32c027';
const MYUSHOP4_RECOVERY_OLD_CAMPAIGN = '1882800587652257';
const CREATOR_WEB_HELD_INDEX_V3 = `${CREATOR_WEB_HELD_INDEX_V2} AND ${MYUSHOP4_RECOVERY_COLUMN} IS NULL`;
// Only code-owned identifiers. Myu's one approved historical operation is
// isolated from Bubpa's live recovery history and cyclic foreign keys.
const creatorUnknownRecoverySchema = clientId => clientId === MYUSHOP4_CREATOR_POLICY_CLIENT
  ? { table: MYUSHOP4_RECOVERY_TABLE, annotation: MYUSHOP4_RECOVERY_COLUMN }
  : { table: 'creator_web_unknown_recoveries', annotation: 'quarantined_by_recovery_id' };
const creatorLeaseQuarantined = row => row?.quarantined_by_recovery_id != null || row?.[MYUSHOP4_RECOVERY_COLUMN] != null;
const CREATOR_WEB_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validCreatorWebOperationId = (value) => typeof value === 'string' && value.length === 36 && CREATOR_WEB_OPERATION_ID.test(value);
const CREATOR_WEB_OUTCOMES = new Set(['NOT_SENT', 'PROVIDER_REJECTED', 'APPLIED_VERIFIED', 'OUTCOME_UNKNOWN']);
const CREATOR_WEB_NOTICE_OUTCOMES = new Set(['APPLIED_VERIFIED', 'OUTCOME_UNKNOWN']);
const CREATOR_WEB_DIGEST_SLOTS = new Set(['12:00', '21:00']);
const CREATOR_WEB_AUTO_LINE_ROUNDING_V1_SQL = `TEXT NOT NULL DEFAULT 'exact-satang'
  CHECK(rounding = 'exact-satang' OR (rounding = 'floor-satang' AND client_id = '${CREATOR_POLICY_DEFAULTS.clientId}'))`;
const CREATOR_WEB_AUTO_LINE_ROUNDING_V2_SQL = `TEXT NOT NULL DEFAULT 'exact-satang'
  CONSTRAINT creator_web_auto_line_rounding_v2 CHECK(rounding = 'exact-satang'
    OR (rounding = 'floor-satang' AND client_id = '${CREATOR_POLICY_DEFAULTS.clientId}')
    OR (rounding = 'ceil-baht' AND previous_budget_minor <= ${Number.MAX_SAFE_INTEGER}
      AND target_budget_minor <= ${Number.MAX_SAFE_INTEGER}
      AND target_budget_minor = ((previous_budget_minor * 6 + 499) / 500) * 100))`;
const CREATOR_WEB_AUTO_LINE_TABLE = 'creator_web_auto_line_deliveries';
const CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE = 'creator_web_auto_line_deliveries_v2_migrate';
const CREATOR_WEB_AUTO_LINE_PENDING_INDEX = 'creator_web_auto_line_deliveries_pending';
const CREATOR_WEB_AUTO_LINE_COLUMNS = ['operation_id','client_id','recipient_user_id','previous_budget_minor','target_budget_minor',
  'rounding','retry_key','message_text','state','verified_at','next_attempt_at','attempts','claim_token','claim_expires_at'];
const CREATOR_WEB_AUTO_LINE_PENDING_SQL = `CREATE INDEX IF NOT EXISTS ${CREATOR_WEB_AUTO_LINE_PENDING_INDEX}
  ON ${CREATOR_WEB_AUTO_LINE_TABLE}(client_id, recipient_user_id, next_attempt_at) WHERE state = 'PENDING';`;
function creatorWebAutoLineTableSql(table) {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    operation_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    previous_budget_minor INTEGER NOT NULL CHECK(previous_budget_minor > 0),
    target_budget_minor INTEGER NOT NULL CHECK(target_budget_minor > previous_budget_minor),
    rounding ${CREATOR_WEB_AUTO_LINE_ROUNDING_V2_SQL},
    retry_key TEXT NOT NULL UNIQUE,
    message_text TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('RESERVED', 'PENDING', 'ACCEPTED', 'UNCONFIRMED', 'EXPIRED', 'NOT_APPLIED')),
    verified_at TEXT,
    next_attempt_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    claim_token TEXT,
    claim_expires_at TEXT,
    CHECK((claim_token IS NULL) = (claim_expires_at IS NULL)),
    CHECK((state = 'PENDING') = (next_attempt_at IS NOT NULL)),
    CHECK((state IN ('RESERVED', 'NOT_APPLIED')) = (verified_at IS NULL)),
    FOREIGN KEY(operation_id) REFERENCES creator_web_policy_leases(operation_id),
    FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
  ) STRICT;`;
}
const CREATOR_PREVIEW_BANGKOK_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: CREATOR_POLICY_DEFAULTS.timezone,
  year: 'numeric', month: '2-digit', day: '2-digit',
});

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DomainError('INVALID_REQUEST', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

function sha256Hash(value, field = 'codeHash') {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new DomainError(
      'INVALID_REQUEST',
      `${field} must be a 64-character hexadecimal SHA-256 hash`,
      { field },
    );
  }
  return value.toLowerCase();
}

function requiredIsoTime(value, field) {
  if (value === undefined || value === null) {
    throw new DomainError('INVALID_REQUEST', `${field} is required`, { field });
  }
  return isoTime(value, field);
}

function json(value, field) {
  try {
    const encoded = JSON.stringify(value ?? {});
    if (encoded === undefined) throw new TypeError('not JSON serializable');
    return encoded;
  } catch (error) {
    throw new DomainError('INVALID_REQUEST', `${field} must be JSON serializable`, {
      field,
      reason: error.message,
    });
  }
}

function isoTime(value, field = 'time') {
  const parsed = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(parsed.getTime())) {
    throw new DomainError('INVALID_REQUEST', `${field} must be a valid date`, { field, value });
  }
  return parsed.toISOString();
}

function parseJson(value) {
  return value === null ? null : JSON.parse(value);
}

function leaseDuration(value) {
  const duration = value ?? DEFAULT_WEBHOOK_LEASE_MS;
  if (!Number.isSafeInteger(duration) || duration < 1_000 || duration > MAX_WEBHOOK_LEASE_MS) {
    throw new DomainError(
      'INVALID_REQUEST',
      `leaseDurationMs must be an integer between 1000 and ${MAX_WEBHOOK_LEASE_MS}`,
      { field: 'leaseDurationMs', value },
    );
  }
  return duration;
}

function safeMinor(value, field, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) {
    throw new DomainError(
      'INVALID_REQUEST',
      `${field} must be a ${positive ? 'positive' : 'non-negative'} safe integer`,
      { field },
    );
  }
  return value;
}

function positiveInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new DomainError(
      'INVALID_REQUEST',
      `${field} must be an integer between 1 and ${maximum}`,
      { field, value },
    );
  }
  return value;
}

function optionalEpochMilliseconds(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DomainError('INVALID_REQUEST', `${field} must be non-negative epoch milliseconds`, {
      field,
      value,
    });
  }
  return value;
}

function compareAutoBoostCommandOrder(incomingTimestamp, incomingSequence, currentProfile) {
  if (
    incomingTimestamp !== null
    && currentProfile.lastCommandTimestampMs !== null
    && incomingTimestamp !== currentProfile.lastCommandTimestampMs
  ) {
    return incomingTimestamp < currentProfile.lastCommandTimestampMs ? -1 : 1;
  }
  if (incomingSequence === currentProfile.lastCommandSequence) return 0;
  return incomingSequence < currentProfile.lastCommandSequence ? -1 : 1;
}

function localDate(value, field = 'localDate') {
  const normalized = requiredString(value, field);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw new DomainError('INVALID_REQUEST', `${field} must use YYYY-MM-DD`, {
      field,
      value,
    });
  }
  const parsed = new Date(`${normalized}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized) {
    throw new DomainError('INVALID_REQUEST', `${field} must be a valid calendar date`, {
      field,
      value,
    });
  }
  return normalized;
}

function jsonArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new DomainError('INVALID_REQUEST', `${field} must be a non-empty array`, { field });
  }
  return parseJson(json(value, field));
}

/**
 * Synchronous SQLite repository. A BEGIN IMMEDIATE transaction plus a
 * state/version compare-and-set makes approval single-use, including when more
 * than one worker is connected to the same database file.
 */
export class SqliteStore {
  constructor(filename = ':memory:') {
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    if (filename !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.#migrate();
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS budget_requests (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        version INTEGER NOT NULL,
        agency_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        ad_account_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS webhook_events (
        provider TEXT NOT NULL,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        request_id TEXT,
        error_code TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_at TEXT,
        last_attempt_at TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(provider, event_id),
        FOREIGN KEY(request_id) REFERENCES budget_requests(id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS execution_jobs (
        request_id TEXT PRIMARY KEY,
        actor_line_user_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'PROCESSING', 'COMPLETED')),
        created_at TEXT NOT NULL,
        available_at TEXT NOT NULL,
        completed_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_at TEXT,
        last_attempt_at TEXT,
        error_json TEXT,
        FOREIGN KEY(request_id) REFERENCES budget_requests(id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS line_approvers (
        client_id TEXT NOT NULL,
        line_user_id TEXT NOT NULL,
        active INTEGER NOT NULL CHECK(active IN (0, 1)),
        paired_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(client_id, line_user_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS line_pairing_tokens (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        code_hash TEXT NOT NULL
          CHECK(length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by_line_user_id TEXT,
        invalidated_at TEXT,
        UNIQUE(client_id, code_hash),
        CHECK(expires_at > created_at),
        CHECK(
          (consumed_at IS NULL AND consumed_by_line_user_id IS NULL)
          OR (consumed_at IS NOT NULL AND consumed_by_line_user_id IS NOT NULL)
        ),
        CHECK(consumed_at IS NULL OR invalidated_at IS NULL),
        CHECK(
          consumed_at IS NULL
          OR (consumed_at >= created_at AND consumed_at < expires_at)
        ),
        CHECK(invalidated_at IS NULL OR invalidated_at >= created_at)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_enrollments (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        code_hash TEXT NOT NULL
          CHECK(length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
        browser_profile TEXT NOT NULL,
        tab_group TEXT NOT NULL,
        business_center_id TEXT NOT NULL,
        seller_mode TEXT NOT NULL,
        page_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        invalidated_at TEXT,
        UNIQUE(client_id, code_hash),
        CHECK(expires_at > created_at),
        CHECK(consumed_at IS NULL OR invalidated_at IS NULL)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_credentials (
        credential_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        public_key_jwk TEXT NOT NULL,
        browser_profile TEXT NOT NULL,
        tab_group TEXT NOT NULL,
        business_center_id TEXT NOT NULL,
        seller_mode TEXT NOT NULL,
        page_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        enrollment_id TEXT NOT NULL,
        FOREIGN KEY(enrollment_id) REFERENCES telemetry_enrollments(id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        credential_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        advertiser_id TEXT NOT NULL,
        business_center_id TEXT NOT NULL,
        seller_mode TEXT NOT NULL,
        page_type TEXT NOT NULL,
        tiktok_account_id TEXT NOT NULL,
        campaign_id TEXT,
        campaign_ref TEXT NOT NULL,
        campaign_name TEXT NOT NULL,
        campaign_type TEXT NOT NULL CHECK(campaign_type = 'LIVE_GMV_MAX'),
        campaign_status TEXT NOT NULL CHECK(campaign_status = 'ACTIVE'),
        currency TEXT NOT NULL CHECK(currency = 'THB'),
        schema_version INTEGER NOT NULL CHECK(schema_version IN (1, 2)),
        ui_schema_fingerprint TEXT NOT NULL,
        daily_budget_minor INTEGER NOT NULL CHECK(daily_budget_minor > 0),
        total_budget_minor INTEGER NOT NULL CHECK(total_budget_minor > 0),
        cost_minor INTEGER NOT NULL CHECK(cost_minor >= 0),
        net_cost_minor INTEGER NOT NULL CHECK(net_cost_minor >= 0),
        gross_revenue_minor INTEGER CHECK(gross_revenue_minor IS NULL OR gross_revenue_minor >= 0),
        gross_roi_milli INTEGER CHECK(gross_roi_milli IS NULL OR gross_roi_milli >= 0),
        net_revenue_minor INTEGER CHECK(net_revenue_minor IS NULL OR net_revenue_minor >= 0),
        net_roi_milli INTEGER CHECK(net_roi_milli IS NULL OR net_roi_milli >= 0),
        gmv_minor INTEGER CHECK(gmv_minor IS NULL OR gmv_minor >= 0),
        policy_cap_minor INTEGER NOT NULL CHECK(policy_cap_minor > 0),
        over_policy_cap INTEGER NOT NULL CHECK(over_policy_cap IN (0, 1)),
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        source_browser_profile TEXT NOT NULL,
        source_tab_group TEXT NOT NULL,
        payload_hash TEXT NOT NULL
          CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
        FOREIGN KEY(credential_id) REFERENCES telemetry_credentials(credential_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_latest (
        client_id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL UNIQUE,
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        FOREIGN KEY(snapshot_id) REFERENCES telemetry_snapshots(snapshot_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_nonces (
        credential_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY(credential_id, nonce),
        FOREIGN KEY(credential_id) REFERENCES telemetry_credentials(credential_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telemetry_alert_evaluations (
        snapshot_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        request_id TEXT,
        evaluated_at TEXT NOT NULL,
        details_json TEXT NOT NULL,
        FOREIGN KEY(snapshot_id) REFERENCES telemetry_snapshots(snapshot_id),
        FOREIGN KEY(request_id) REFERENCES budget_requests(id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS campaign_shortcuts (
        client_id TEXT NOT NULL,
        shortcut_name TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision > 0),
        campaign_name_template TEXT NOT NULL,
        daily_budget_minor INTEGER NOT NULL CHECK(daily_budget_minor > 0),
        target_roi_milli INTEGER NOT NULL CHECK(target_roi_milli > 0),
        top_up_threshold_bps INTEGER NOT NULL
          CHECK(top_up_threshold_bps > 0 AND top_up_threshold_bps < 10000),
        created_at TEXT NOT NULL,
        created_by_line_user_id TEXT NOT NULL,
        PRIMARY KEY(client_id, shortcut_name, revision)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS report_subscriptions (
        client_id TEXT NOT NULL,
        line_user_id TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL
          CHECK(interval_minutes BETWEEN 60 AND 1440),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        next_due_at TEXT NOT NULL,
        last_occurrence_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(client_id, line_user_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS campaign_control_requests (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        action TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN (
          'PENDING_CONFIRMATION', 'CONFIRMED_DRY_RUN', 'CONFIRMED',
          'CANCELLED', 'EXPIRED'
        )),
        version INTEGER NOT NULL CHECK(version > 0),
        requested_by_line_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS coupon_schedules (
        id TEXT PRIMARY KEY,
        control_request_id TEXT UNIQUE,
        client_id TEXT NOT NULL,
        line_user_id TEXT NOT NULL,
        event_at TEXT NOT NULL,
        notify_at TEXT NOT NULL,
        budget_minor INTEGER NOT NULL CHECK(budget_minor > 0),
        status TEXT NOT NULL CHECK(status IN (
          'PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED'
        )),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_error TEXT,
        FOREIGN KEY(control_request_id) REFERENCES campaign_control_requests(id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS auto_boost_profiles (
        client_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK(revision > 0),
        activation_generation INTEGER NOT NULL DEFAULT 0
          CHECK(activation_generation >= 0),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
        execution_mode TEXT NOT NULL CHECK(execution_mode = 'DRY_RUN'),
        last_command_sequence INTEGER NOT NULL CHECK(last_command_sequence > 0),
        last_command_timestamp_ms INTEGER CHECK(last_command_timestamp_ms >= 0),
        base_budget_minor INTEGER NOT NULL CHECK(base_budget_minor > 0),
        target_budget_minor INTEGER NOT NULL CHECK(target_budget_minor > 0),
        policy_cap_minor INTEGER NOT NULL CHECK(policy_cap_minor > 0),
        boost_bps INTEGER NOT NULL CHECK(boost_bps > 0 AND boost_bps <= 10000),
        lead_minutes INTEGER NOT NULL CHECK(lead_minutes BETWEEN 1 AND 1440),
        original_windows_json TEXT NOT NULL,
        merged_windows_json TEXT NOT NULL,
        source_event_id TEXT NOT NULL UNIQUE,
        last_toggle_source_event_id TEXT,
        last_toggle_enabled INTEGER CHECK(last_toggle_enabled IN (0, 1)),
        owner_line_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(target_budget_minor >= base_budget_minor),
        CHECK(target_budget_minor <= policy_cap_minor)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS auto_boost_occurrences (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision > 0),
        activation_generation INTEGER NOT NULL CHECK(activation_generation > 0),
        local_date TEXT NOT NULL,
        block_index INTEGER NOT NULL CHECK(block_index >= 0),
        phase TEXT NOT NULL CHECK(phase IN ('BOOST', 'RESTORE')),
        due_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'PENDING', 'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN', 'SKIPPED',
          'FAILED', 'CANCELLED'
        )),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
        lease_token TEXT,
        lease_expires_at TEXT,
        last_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY(client_id) REFERENCES auto_boost_profiles(client_id),
        UNIQUE(client_id, revision, activation_generation, local_date, block_index, phase),
        CHECK(deadline_at >= due_at),
        CHECK(
          (status = 'PROCESSING' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR (status <> 'PROCESSING' AND lease_token IS NULL AND lease_expires_at IS NULL)
        )
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_auto_policies (
        client_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK(revision > 0),
        campaign_cap_minor INTEGER NOT NULL CHECK(campaign_cap_minor > 0),
        client_day_cap_minor INTEGER NOT NULL CHECK(client_day_cap_minor > 0),
        threshold_bps INTEGER NOT NULL CHECK(threshold_bps = 8000),
        increase_bps INTEGER NOT NULL CHECK(increase_bps = 2000),
        timezone TEXT NOT NULL CHECK(timezone = 'Asia/Bangkok'),
        mode TEXT NOT NULL CHECK(mode IN ('AUTO_PENDING_TEST', 'PAUSED', 'AUTO')),
        execution_enabled INTEGER NOT NULL CHECK(execution_enabled IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_cap_changes (
        nonce TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        owner_line_user_id TEXT NOT NULL,
        source_event_id TEXT NOT NULL UNIQUE,
        base_revision INTEGER NOT NULL CHECK(base_revision > 0),
        cap_minor INTEGER NOT NULL CHECK(cap_minor > 0),
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'CONFIRMED', 'CANCELLED')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        applied_revision INTEGER,
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_budget_preview_notifications (
        client_id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        preview_key TEXT NOT NULL,
        policy_revision INTEGER NOT NULL CHECK(policy_revision > 0),
        claimed_at TEXT NOT NULL,
        PRIMARY KEY(client_id, local_date, preview_key),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS creator_budget_preview_client_claimed_at
        ON creator_budget_preview_notifications(client_id, claimed_at);

      -- Lease expiry ends dispatch authority; it does not end policy exclusion.
      -- NULL and UNKNOWN outcomes keep the lock until a proven terminal result.
      CREATE TABLE IF NOT EXISTS creator_web_policy_leases (
        operation_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        policy_revision INTEGER NOT NULL CHECK(policy_revision > 0),
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        outcome TEXT CHECK(outcome IN ('NOT_SENT', 'PROVIDER_REJECTED', 'APPLIED_VERIFIED', 'OUTCOME_UNKNOWN')),
        outcome_at TEXT,
        CHECK(expires_at > acquired_at),
        CHECK((outcome IS NULL AND outcome_at IS NULL) OR (outcome IS NOT NULL AND outcome_at IS NOT NULL)),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_web_line_notices (
        operation_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('APPLIED_VERIFIED', 'OUTCOME_UNKNOWN')),
        created_at TEXT NOT NULL,
        claimed_at TEXT,
        FOREIGN KEY(operation_id) REFERENCES creator_web_policy_leases(operation_id),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS creator_web_line_notices_pending
        ON creator_web_line_notices(client_id, created_at, operation_id) WHERE claimed_at IS NULL;

      -- Automation notifications bind to a real policy lease and an explicitly
      -- verified recipient before dispatch. Only a proven apply queues a push.
      ${creatorWebAutoLineTableSql(CREATOR_WEB_AUTO_LINE_TABLE)}
      ${CREATOR_WEB_AUTO_LINE_PENDING_SQL}

      -- Check failures are independent of budget leases. Retain the incident
      -- key after completion so an old bridge retry cannot generate a new push.
      CREATE TABLE IF NOT EXISTS creator_web_check_failure_alerts (
        incident_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        recipient_sha256 TEXT NOT NULL CHECK(length(recipient_sha256)=64),
        advertiser_name TEXT NOT NULL,
        tiktok_username TEXT NOT NULL,
        failed_checks INTEGER NOT NULL CHECK(failed_checks=10),
        created_at TEXT NOT NULL,
        retry_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('PENDING','ACCEPTED','UNCONFIRMED','EXPIRED')),
        next_attempt_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        claim_token TEXT,
        claim_expires_at TEXT,
        CHECK((claim_token IS NULL) = (claim_expires_at IS NULL)),
        CHECK((state = 'PENDING') = (next_attempt_at IS NOT NULL))
      ) STRICT;

      CREATE INDEX IF NOT EXISTS creator_web_check_failure_alerts_pending
        ON creator_web_check_failure_alerts(client_id, recipient_sha256, next_attempt_at) WHERE state='PENDING';

      -- Mutable diagnostics are separate from immutable budget/delivery proof.
      CREATE TABLE IF NOT EXISTS creator_line_delivery_diagnostics (
        lane TEXT NOT NULL CHECK(lane IN ('AUTO_BUDGET_RESULT','AUTO_CHECK_FAILURES','PPAN_AUTO_WATCH')),
        item_id TEXT NOT NULL, client_id TEXT NOT NULL,
        error_code TEXT, http_status INTEGER CHECK(http_status IS NULL OR http_status BETWEEN 100 AND 599),
        quota_hold INTEGER NOT NULL DEFAULT 0 CHECK(quota_hold IN (0,1)),
        last_attempt_at TEXT NOT NULL,last_accepted_at TEXT,
        PRIMARY KEY(lane,item_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_web_not_sent_cancellations (
        operation_id TEXT PRIMARY KEY,client_id TEXT NOT NULL,policy_revision INTEGER NOT NULL CHECK(policy_revision>0),
        campaign_id TEXT,provider_not_sent INTEGER NOT NULL CHECK(provider_not_sent=1),created_at TEXT NOT NULL,
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS creator_web_cancel_immutable_update BEFORE UPDATE ON creator_web_not_sent_cancellations BEGIN
        SELECT RAISE(ABORT,'Creator no-send cancellation is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_cancel_immutable_delete BEFORE DELETE ON creator_web_not_sent_cancellations BEGIN
        SELECT RAISE(ABORT,'Creator no-send cancellation is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_cancel_prevents_late_lease BEFORE INSERT ON creator_web_policy_leases
      WHEN EXISTS(SELECT 1 FROM creator_web_not_sent_cancellations c WHERE c.operation_id=NEW.operation_id) BEGIN
        SELECT RAISE(ABORT,'Creator acquisition was durably cancelled');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_cancel_preserves_no_send BEFORE UPDATE OF outcome ON creator_web_policy_leases
      WHEN NEW.outcome IS NOT 'NOT_SENT' AND EXISTS(SELECT 1 FROM creator_web_not_sent_cancellations c WHERE c.operation_id=OLD.operation_id) BEGIN
        SELECT RAISE(ABORT,'Creator no-send outcome is immutable');
      END;

      CREATE TABLE IF NOT EXISTS creator_ppan_auto_watch_contact (
        id INTEGER PRIMARY KEY CHECK(id=1),
        session_id TEXT,
        arm_state TEXT NOT NULL CHECK(arm_state IN ('ACTIVE', 'INACTIVE')),
        checked_at TEXT NOT NULL,
        CHECK(arm_state <> 'ACTIVE' OR session_id IS NOT NULL)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_ppan_auto_watch_alerts (
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('OUTCOME_UNKNOWN','HEARTBEAT_STALE','CHECKS_FAILING','WATCH_UNAVAILABLE')),
        incident_key TEXT NOT NULL,
        owner_hash TEXT NOT NULL,
        retry_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('PENDING','ACCEPTED','UNCONFIRMED')),
        created_at TEXT NOT NULL,
        next_attempt_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        claim_token TEXT,
        claim_expires_at TEXT,
        PRIMARY KEY(session_id,kind,incident_key),
        CHECK((claim_token IS NULL) = (claim_expires_at IS NULL)),
        CHECK((state = 'PENDING') = (next_attempt_at IS NOT NULL))
      ) STRICT;

      CREATE TABLE IF NOT EXISTS creator_web_digest_claims (
        client_id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        slot TEXT NOT NULL CHECK(slot IN ('12:00', '21:00')),
        claimed_at TEXT NOT NULL,
        PRIMARY KEY(client_id, local_date, slot),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      -- This is a separate, one-shot test ledger, not an Auto optimization job.
      -- An uncertain dispatch keeps the cap lock across restarts indefinitely.
      CREATE TABLE IF NOT EXISTS creator_budget_tests (
        permit_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        permit_digest TEXT NOT NULL,
        owner_line_user_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('WAITING', 'SENDING', 'UNKNOWN', 'TERMINAL')),
        lock_held INTEGER NOT NULL CHECK(lock_held IN (0, 1)),
        api_status TEXT,
        response_json TEXT,
        dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK(dispatch_count >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        dispatched_at TEXT,
        UNIQUE(client_id, local_date),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS creator_budget_test_client_lock
        ON creator_budget_tests(client_id) WHERE lock_held = 1;

      CREATE TABLE IF NOT EXISTS creator_budget_test_notifications (
        permit_id TEXT NOT NULL,
        status TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        PRIMARY KEY(permit_id, status),
        FOREIGN KEY(permit_id) REFERENCES creator_budget_tests(permit_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS audit_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT,
        event_type TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        occurred_at TEXT NOT NULL,
        details_json TEXT NOT NULL,
        FOREIGN KEY(request_id) REFERENCES budget_requests(id)
      ) STRICT;
    `);

    // SQLite cannot add several columns in one ALTER and existing MVP database
    // files predate leases/updated_at, so additions are deliberately idempotent.
    this.#ensureColumn('budget_requests', 'updated_at', 'TEXT');
    this.#ensureColumn('webhook_events', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('webhook_events', 'lease_token', 'TEXT');
    this.#ensureColumn('webhook_events', 'lease_expires_at', 'TEXT');
    this.#ensureColumn('webhook_events', 'last_attempt_at', 'TEXT');
    // Existing pending or accepted deliveries are exact and retain their
    // immutable contents and retry key. Lock discovery + addition together.
    this.#migrateCreatorWebAutoLineRounding();
    this.#migrateCreatorWebUnknownRecovery();
    // The first LINE-controls build created coupon_schedules without its
    // control-request link. Adding a nullable referenced column is safe for
    // those intermediate databases, while fresh databases receive the same
    // constraint in CREATE TABLE above.
    this.#ensureColumn(
      'coupon_schedules',
      'control_request_id',
      'TEXT REFERENCES campaign_control_requests(id)',
    );
    this.#migrateTelemetrySchemaV2();
    this.#backfillBudgetUpdatedAt();
    this.#assertNoActiveRequestDuplicates();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS budget_requests_state_idx
        ON budget_requests(state, expires_at);
      CREATE INDEX IF NOT EXISTS budget_requests_account_idx
        ON budget_requests(ad_account_id, state);
      CREATE INDEX IF NOT EXISTS budget_requests_latest_idx
        ON budget_requests(ad_account_id, campaign_id, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS budget_requests_one_active_idx
        ON budget_requests(ad_account_id, campaign_id)
        WHERE state IN ('PENDING_INPUT', 'PENDING_APPROVAL', 'EXECUTING');
      CREATE INDEX IF NOT EXISTS webhook_events_claim_idx
        ON webhook_events(status, lease_expires_at, received_at);
      CREATE INDEX IF NOT EXISTS execution_jobs_claim_idx
        ON execution_jobs(status, available_at, lease_expires_at, created_at);
      CREATE INDEX IF NOT EXISTS line_approvers_active_idx
        ON line_approvers(client_id, active, line_user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS line_pairing_tokens_one_open_idx
        ON line_pairing_tokens(client_id)
        WHERE consumed_at IS NULL AND invalidated_at IS NULL;
      CREATE INDEX IF NOT EXISTS line_pairing_tokens_lookup_idx
        ON line_pairing_tokens(client_id, code_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS telemetry_enrollments_one_open_idx
        ON telemetry_enrollments(client_id)
        WHERE consumed_at IS NULL AND invalidated_at IS NULL;
      DROP INDEX IF EXISTS telemetry_credentials_one_active_install_idx;
      CREATE UNIQUE INDEX IF NOT EXISTS telemetry_credentials_one_active_client_idx
        ON telemetry_credentials(client_id)
        WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS telemetry_credentials_client_idx
        ON telemetry_credentials(client_id, revoked_at, created_at);
      CREATE INDEX IF NOT EXISTS telemetry_snapshots_client_time_idx
        ON telemetry_snapshots(client_id, observed_at DESC, received_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_nonces_received_idx
        ON telemetry_nonces(received_at);
      CREATE INDEX IF NOT EXISTS telemetry_alert_evaluations_time_idx
        ON telemetry_alert_evaluations(evaluated_at);
      CREATE INDEX IF NOT EXISTS campaign_shortcuts_latest_idx
        ON campaign_shortcuts(client_id, shortcut_name, revision DESC);
      CREATE INDEX IF NOT EXISTS report_subscriptions_due_idx
        ON report_subscriptions(enabled, next_due_at);
      CREATE INDEX IF NOT EXISTS campaign_control_requests_client_idx
        ON campaign_control_requests(client_id, state, expires_at);
      CREATE INDEX IF NOT EXISTS coupon_schedules_due_idx
        ON coupon_schedules(status, notify_at);
      CREATE UNIQUE INDEX IF NOT EXISTS coupon_schedules_control_request_idx
        ON coupon_schedules(control_request_id)
        WHERE control_request_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS auto_boost_profiles_toggle_event_idx
        ON auto_boost_profiles(last_toggle_source_event_id)
        WHERE last_toggle_source_event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS auto_boost_occurrences_claim_idx
        ON auto_boost_occurrences(status, due_at, deadline_at, lease_expires_at);
      CREATE INDEX IF NOT EXISTS auto_boost_occurrences_profile_idx
        ON auto_boost_occurrences(
          client_id, revision, activation_generation, local_date, block_index, phase
        );
      CREATE INDEX IF NOT EXISTS audit_events_request_idx
        ON audit_events(request_id, sequence);
    `);
  }

  #migrateCreatorWebAutoLineRounding() {
    this.#transaction(() => {
      const getTable = this.db.prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?');
      const current = getTable.get('table', CREATOR_WEB_AUTO_LINE_TABLE)?.sql;
      if (current?.includes(CREATOR_WEB_AUTO_LINE_ROUNDING_V2_SQL)) return;

      // Pre-rounding SQLite files first acquire the original exact default.
      this.#ensureColumn(CREATOR_WEB_AUTO_LINE_TABLE, 'rounding', CREATOR_WEB_AUTO_LINE_ROUNDING_V1_SQL);
      const legacy = getTable.get('table', CREATOR_WEB_AUTO_LINE_TABLE)?.sql;
      const columns = this.db.prepare(`PRAGMA table_info(${CREATOR_WEB_AUTO_LINE_TABLE})`).all().map(row => row.name);
      const extraObjects = this.db.prepare(`SELECT name FROM sqlite_schema WHERE tbl_name = ? AND
        (type = 'trigger' OR (type = 'index' AND sql IS NOT NULL AND name <> ?))`).all(CREATOR_WEB_AUTO_LINE_TABLE, CREATOR_WEB_AUTO_LINE_PENDING_INDEX);
      const incomingKeys = this.db.prepare(`SELECT m.name FROM sqlite_schema m, pragma_foreign_key_list(m.name) fk
        WHERE m.type = 'table' AND fk."table" = ? LIMIT 1`).get(CREATOR_WEB_AUTO_LINE_TABLE);
      if (!legacy?.includes(CREATOR_WEB_AUTO_LINE_ROUNDING_V1_SQL) || columns.length !== CREATOR_WEB_AUTO_LINE_COLUMNS.length ||
        !CREATOR_WEB_AUTO_LINE_COLUMNS.every(column => columns.includes(column)) || extraObjects.length || incomingKeys ||
        getTable.get('table', CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE)) throw new Error('Unrecognized Creator Auto LINE delivery schema');

      // Keep the original rounding column authoritative even across binary
      // rollback. Copy and verify every existing row before the atomic swap.
      const fields = CREATOR_WEB_AUTO_LINE_COLUMNS.join(',');
      this.db.exec(creatorWebAutoLineTableSql(CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE));
      const oldCount = this.db.prepare(`SELECT count(*) AS total FROM ${CREATOR_WEB_AUTO_LINE_TABLE}`).get().total;
      const copied = this.db.prepare(`INSERT INTO ${CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE} (${fields})
        SELECT ${fields} FROM ${CREATOR_WEB_AUTO_LINE_TABLE}`).run();
      const mismatch = this.db.prepare(`SELECT 1 FROM (SELECT ${fields} FROM ${CREATOR_WEB_AUTO_LINE_TABLE}
        EXCEPT SELECT ${fields} FROM ${CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE}) LIMIT 1`).get();
      const foreignKeyViolation = this.db.prepare(`PRAGMA foreign_key_check(${CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE})`).get();
      if (copied.changes !== oldCount || mismatch || foreignKeyViolation) throw new Error('Creator Auto LINE delivery migration proof failed');
      this.db.exec(`DROP TABLE ${CREATOR_WEB_AUTO_LINE_TABLE};
        ALTER TABLE ${CREATOR_WEB_AUTO_LINE_MIGRATION_TABLE} RENAME TO ${CREATOR_WEB_AUTO_LINE_TABLE};
        ${CREATOR_WEB_AUTO_LINE_PENDING_SQL}`);
    });
  }

  #migrateCreatorWebUnknownRecovery() {
    this.#transaction(() => {
      const normalize = value => value.replace(/\bIF NOT EXISTS\s+/ig, '').replace(/\s+/g, ' ').trim();
      const index = this.db.prepare('SELECT tbl_name,sql FROM sqlite_schema WHERE type=? AND name=?').get('index', CREATOR_WEB_HELD_INDEX);
      if (index && (index.tbl_name !== 'creator_web_policy_leases' || ![CREATOR_WEB_HELD_INDEX_V1, CREATOR_WEB_HELD_INDEX_V2, CREATOR_WEB_HELD_INDEX_V3]
        .some(sql => normalize(sql) === normalize(index.sql)))) throw new Error('Unrecognized Creator policy lease fence schema');
      this.db.exec(`CREATE TABLE IF NOT EXISTS creator_web_unknown_recoveries (
        recovery_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL CHECK(client_id='${BUBPA_SHOP189_CREATOR_POLICY_CLIENT}'),
        old_operation_id TEXT NOT NULL UNIQUE,
        old_campaign_id TEXT NOT NULL,
        new_campaign_id TEXT NOT NULL CHECK(new_campaign_id<>old_campaign_id),
        policy_revision INTEGER NOT NULL CHECK(policy_revision>0),
        operator_user_id INTEGER NOT NULL CHECK(operator_user_id>0),
        acknowledged_unknown INTEGER NOT NULL CHECK(acknowledged_unknown=1),
        created_at TEXT NOT NULL,
        FOREIGN KEY(old_operation_id) REFERENCES creator_web_policy_leases(operation_id),
        FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
      ) STRICT;`);
      this.#ensureColumn('creator_web_policy_leases', 'quarantined_by_recovery_id', 'TEXT REFERENCES creator_web_unknown_recoveries(recovery_id)');
      this.#ensureColumn('creator_web_policy_leases', 'campaign_id', 'TEXT');
      const columns = this.db.prepare('PRAGMA table_info(creator_web_policy_leases)').all();
      const references = this.db.prepare('PRAGMA foreign_key_list(creator_web_policy_leases)').all();
      if (!['quarantined_by_recovery_id', 'campaign_id'].every(name => columns.some(column => column.name === name && column.type === 'TEXT'
        && column.notnull === 0 && column.dflt_value === null)) || !references.some(key => key.from === 'quarantined_by_recovery_id'
          && key.table === 'creator_web_unknown_recoveries' && key.to === 'recovery_id')) throw new Error('Unrecognized Creator UNKNOWN annotation schema');
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS creator_web_recovery_valid_insert BEFORE INSERT ON creator_web_unknown_recoveries BEGIN
          SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM creator_web_policy_leases l JOIN creator_auto_policies p ON p.client_id=l.client_id
            WHERE l.operation_id=NEW.old_operation_id AND l.client_id=NEW.client_id AND l.outcome='OUTCOME_UNKNOWN'
              AND l.quarantined_by_recovery_id IS NULL AND l.policy_revision=NEW.policy_revision AND p.revision=NEW.policy_revision
              AND NEW.created_at>=l.outcome_at AND NEW.created_at>=p.updated_at)
            THEN RAISE(ABORT,'Invalid Creator UNKNOWN quarantine proof') END;
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_recovery_immutable_update BEFORE UPDATE ON creator_web_unknown_recoveries BEGIN
          SELECT RAISE(ABORT,'Creator UNKNOWN recovery audit is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_recovery_immutable_delete BEFORE DELETE ON creator_web_unknown_recoveries BEGIN
          SELECT RAISE(ABORT,'Creator UNKNOWN recovery audit is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_valid_annotation BEFORE UPDATE OF quarantined_by_recovery_id ON creator_web_policy_leases
        WHEN NEW.quarantined_by_recovery_id IS NOT NULL BEGIN
          SELECT CASE WHEN OLD.quarantined_by_recovery_id IS NOT NULL OR OLD.outcome<>'OUTCOME_UNKNOWN'
            OR NEW.operation_id<>OLD.operation_id OR NEW.client_id<>OLD.client_id OR NEW.outcome IS NOT OLD.outcome
            OR NEW.policy_revision<>OLD.policy_revision OR NEW.acquired_at<>OLD.acquired_at OR NEW.expires_at<>OLD.expires_at
            OR NEW.outcome_at IS NOT OLD.outcome_at OR NEW.campaign_id IS NOT OLD.campaign_id
            OR NOT EXISTS(SELECT 1 FROM creator_web_unknown_recoveries r WHERE r.recovery_id=NEW.quarantined_by_recovery_id
              AND r.old_operation_id=OLD.operation_id AND r.client_id=OLD.client_id AND r.policy_revision=OLD.policy_revision)
            THEN RAISE(ABORT,'Invalid Creator UNKNOWN quarantine annotation') END;
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_no_insert BEFORE INSERT ON creator_web_policy_leases
        WHEN NEW.quarantined_by_recovery_id IS NOT NULL BEGIN
          SELECT RAISE(ABORT,'Creator UNKNOWN quarantine requires an existing lease');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_lease_identity_immutable BEFORE UPDATE ON creator_web_policy_leases
        WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.client_id IS NOT OLD.client_id OR NEW.policy_revision IS NOT OLD.policy_revision
          OR NEW.acquired_at IS NOT OLD.acquired_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.campaign_id IS NOT OLD.campaign_id BEGIN
          SELECT RAISE(ABORT,'Creator policy lease identity is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_lease_update BEFORE UPDATE ON creator_web_policy_leases
        WHEN OLD.quarantined_by_recovery_id IS NOT NULL BEGIN
          SELECT RAISE(ABORT,'Quarantined Creator lease is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_lease_delete BEFORE DELETE ON creator_web_policy_leases
        WHEN OLD.quarantined_by_recovery_id IS NOT NULL BEGIN
          SELECT RAISE(ABORT,'Quarantined Creator lease is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_outbox_update BEFORE UPDATE ON creator_web_auto_line_deliveries
        WHEN EXISTS(SELECT 1 FROM creator_web_policy_leases l WHERE l.operation_id=OLD.operation_id AND l.quarantined_by_recovery_id IS NOT NULL) BEGIN
          SELECT RAISE(ABORT,'Quarantined Creator Auto proof is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_quarantine_outbox_delete BEFORE DELETE ON creator_web_auto_line_deliveries
        WHEN EXISTS(SELECT 1 FROM creator_web_policy_leases l WHERE l.operation_id=OLD.operation_id AND l.quarantined_by_recovery_id IS NOT NULL) BEGIN
          SELECT RAISE(ABORT,'Quarantined Creator Auto proof is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS creator_web_recovery_campaign_insert BEFORE INSERT ON creator_web_policy_leases
        WHEN EXISTS(SELECT 1 FROM creator_web_unknown_recoveries r JOIN creator_web_policy_leases l ON l.quarantined_by_recovery_id=r.recovery_id
          WHERE r.client_id=NEW.client_id) BEGIN
          SELECT CASE WHEN NEW.campaign_id IS NOT (SELECT r.new_campaign_id FROM creator_web_unknown_recoveries r
            JOIN creator_web_policy_leases l ON l.quarantined_by_recovery_id=r.recovery_id WHERE r.client_id=NEW.client_id
            ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1) THEN RAISE(ABORT,'Creator recovery campaign is restricted') END;
        END;
      `);
      this.#migrateMyushop4UnknownRecovery(normalize);
      if (!index || normalize(index.sql) !== normalize(CREATOR_WEB_HELD_INDEX_V3)) {
        this.db.exec(`DROP INDEX IF EXISTS ${CREATOR_WEB_HELD_INDEX}; ${CREATOR_WEB_HELD_INDEX_V3};`);
      }
      if (this.db.prepare('PRAGMA foreign_key_check(creator_web_unknown_recoveries)').get() ||
        this.db.prepare(`PRAGMA foreign_key_check(${MYUSHOP4_RECOVERY_TABLE})`).get() ||
        this.db.prepare('PRAGMA foreign_key_check(creator_web_policy_leases)').get()) throw new Error('Creator UNKNOWN recovery foreign key proof failed');
    });
  }

  #migrateMyushop4UnknownRecovery(normalize) {
    const table = MYUSHOP4_RECOVERY_TABLE, annotation = MYUSHOP4_RECOVERY_COLUMN;
    const schema = `CREATE TABLE IF NOT EXISTS ${table} (
      recovery_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL CHECK(client_id='${MYUSHOP4_CREATOR_POLICY_CLIENT}'),
      old_operation_id TEXT NOT NULL UNIQUE CHECK(old_operation_id='${MYUSHOP4_RECOVERY_OLD_OPERATION}'),
      old_campaign_id TEXT NOT NULL CHECK(old_campaign_id='${MYUSHOP4_RECOVERY_OLD_CAMPAIGN}'),
      new_campaign_id TEXT NOT NULL CHECK(new_campaign_id<>old_campaign_id AND length(new_campaign_id) BETWEEN 10 AND 25
        AND new_campaign_id GLOB '[1-9]*' AND new_campaign_id NOT GLOB '*[^0-9]*'),
      policy_revision INTEGER NOT NULL CHECK(policy_revision>0),
      operator_user_id INTEGER NOT NULL CHECK(operator_user_id>0),
      acknowledged_unknown INTEGER NOT NULL CHECK(acknowledged_unknown=1),
      created_at TEXT NOT NULL,
      FOREIGN KEY(old_operation_id) REFERENCES creator_web_policy_leases(operation_id),
      FOREIGN KEY(client_id) REFERENCES creator_auto_policies(client_id)
    ) STRICT`;
    const existing = this.db.prepare('SELECT type,sql FROM sqlite_schema WHERE name=?').get(table);
    if (existing && (existing.type !== 'table' || typeof existing.sql !== 'string' ||
      normalize(schema) !== normalize(existing.sql))) throw new Error('Unrecognized Myushop4 recovery schema');
    this.db.exec(schema);
    this.#ensureColumn('creator_web_policy_leases', annotation, `TEXT REFERENCES ${table}(recovery_id)`);
    const column = this.db.prepare('PRAGMA table_info(creator_web_policy_leases)').all().find(row => row.name === annotation);
    const references = this.db.prepare('PRAGMA foreign_key_list(creator_web_policy_leases)').all();
    if (!column || column.type !== 'TEXT' || column.notnull !== 0 || column.dflt_value !== null ||
      !references.some(key => key.from === annotation && key.table === table && key.to === 'recovery_id')) {
      throw new Error('Unrecognized Myushop4 UNKNOWN annotation schema');
    }
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_recovery_valid_insert BEFORE INSERT ON ${table} BEGIN
        SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM creator_web_policy_leases l
          JOIN creator_auto_policies p ON p.client_id=l.client_id
          JOIN creator_web_auto_line_deliveries d ON d.operation_id=l.operation_id AND d.client_id=l.client_id
          WHERE l.operation_id=NEW.old_operation_id AND l.client_id=NEW.client_id AND l.outcome='OUTCOME_UNKNOWN'
            AND l.quarantined_by_recovery_id IS NULL AND l.${annotation} IS NULL
            AND (l.campaign_id IS NULL OR l.campaign_id=NEW.old_campaign_id)
            AND l.policy_revision=NEW.policy_revision AND p.revision=NEW.policy_revision
            AND NEW.created_at>=l.outcome_at AND NEW.created_at>=p.updated_at AND d.state='RESERVED')
          THEN RAISE(ABORT,'Invalid Myushop4 UNKNOWN quarantine proof') END;
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_recovery_immutable_update BEFORE UPDATE ON ${table} BEGIN
        SELECT RAISE(ABORT,'Myushop4 UNKNOWN recovery audit is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_recovery_immutable_delete BEFORE DELETE ON ${table} BEGIN
        SELECT RAISE(ABORT,'Myushop4 UNKNOWN recovery audit is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_valid_annotation
      BEFORE UPDATE OF ${annotation} ON creator_web_policy_leases WHEN NEW.${annotation} IS NOT NULL BEGIN
        SELECT CASE WHEN OLD.${annotation} IS NOT NULL OR OLD.quarantined_by_recovery_id IS NOT NULL
          OR NEW.quarantined_by_recovery_id IS NOT NULL OR OLD.outcome IS NOT 'OUTCOME_UNKNOWN'
          OR NEW.outcome IS NOT OLD.outcome OR NEW.outcome_at IS NOT OLD.outcome_at
          OR NOT EXISTS(SELECT 1 FROM ${table} r WHERE r.recovery_id=NEW.${annotation}
            AND r.old_operation_id=OLD.operation_id AND r.client_id=OLD.client_id AND r.policy_revision=OLD.policy_revision)
          THEN RAISE(ABORT,'Invalid Myushop4 UNKNOWN quarantine annotation') END;
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_no_insert BEFORE INSERT ON creator_web_policy_leases
      WHEN NEW.${annotation} IS NOT NULL BEGIN
        SELECT RAISE(ABORT,'Myushop4 UNKNOWN quarantine requires an existing lease');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_lease_update BEFORE UPDATE ON creator_web_policy_leases
      WHEN OLD.${annotation} IS NOT NULL BEGIN
        SELECT RAISE(ABORT,'Quarantined Myushop4 lease is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_lease_delete BEFORE DELETE ON creator_web_policy_leases
      WHEN OLD.${annotation} IS NOT NULL BEGIN
        SELECT RAISE(ABORT,'Quarantined Myushop4 lease is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_outbox_update BEFORE UPDATE ON creator_web_auto_line_deliveries
      WHEN EXISTS(SELECT 1 FROM creator_web_policy_leases l WHERE l.operation_id=OLD.operation_id AND l.${annotation} IS NOT NULL) BEGIN
        SELECT RAISE(ABORT,'Quarantined Myushop4 Auto proof is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_quarantine_outbox_delete BEFORE DELETE ON creator_web_auto_line_deliveries
      WHEN EXISTS(SELECT 1 FROM creator_web_policy_leases l WHERE l.operation_id=OLD.operation_id AND l.${annotation} IS NOT NULL) BEGIN
        SELECT RAISE(ABORT,'Quarantined Myushop4 Auto proof is immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS creator_web_myu_recovery_campaign_insert BEFORE INSERT ON creator_web_policy_leases
      WHEN EXISTS(SELECT 1 FROM ${table} r JOIN creator_web_policy_leases l ON l.${annotation}=r.recovery_id
        WHERE r.client_id=NEW.client_id) BEGIN
        SELECT CASE WHEN NEW.campaign_id IS NOT (SELECT r.new_campaign_id FROM ${table} r
          JOIN creator_web_policy_leases l ON l.${annotation}=r.recovery_id WHERE r.client_id=NEW.client_id)
          THEN RAISE(ABORT,'Myushop4 recovery campaign is restricted') END;
      END;
    `);
  }

  #ensureColumn(table, column, declaration) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((candidate) => candidate.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    }
  }

  #migrateTelemetrySchemaV2() {
    const table = this.db.prepare(`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_snapshots'
    `).get();
    if (!table?.sql || /schema_version\s+IN\s*\(1,\s*2\)/i.test(table.sql)) return;
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE telemetry_snapshots_v2 (
          snapshot_id TEXT PRIMARY KEY,
          credential_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          advertiser_id TEXT NOT NULL,
          business_center_id TEXT NOT NULL,
          seller_mode TEXT NOT NULL,
          page_type TEXT NOT NULL,
          tiktok_account_id TEXT NOT NULL,
          campaign_id TEXT,
          campaign_ref TEXT NOT NULL,
          campaign_name TEXT NOT NULL,
          campaign_type TEXT NOT NULL CHECK(campaign_type = 'LIVE_GMV_MAX'),
          campaign_status TEXT NOT NULL CHECK(campaign_status = 'ACTIVE'),
          currency TEXT NOT NULL CHECK(currency = 'THB'),
          schema_version INTEGER NOT NULL CHECK(schema_version IN (1, 2)),
          ui_schema_fingerprint TEXT NOT NULL,
          daily_budget_minor INTEGER NOT NULL CHECK(daily_budget_minor > 0),
          total_budget_minor INTEGER NOT NULL CHECK(total_budget_minor > 0),
          cost_minor INTEGER NOT NULL CHECK(cost_minor >= 0),
          net_cost_minor INTEGER NOT NULL CHECK(net_cost_minor >= 0),
          gross_revenue_minor INTEGER CHECK(gross_revenue_minor IS NULL OR gross_revenue_minor >= 0),
          gross_roi_milli INTEGER CHECK(gross_roi_milli IS NULL OR gross_roi_milli >= 0),
          net_revenue_minor INTEGER CHECK(net_revenue_minor IS NULL OR net_revenue_minor >= 0),
          net_roi_milli INTEGER CHECK(net_roi_milli IS NULL OR net_roi_milli >= 0),
          gmv_minor INTEGER CHECK(gmv_minor IS NULL OR gmv_minor >= 0),
          policy_cap_minor INTEGER NOT NULL CHECK(policy_cap_minor > 0),
          over_policy_cap INTEGER NOT NULL CHECK(over_policy_cap IN (0, 1)),
          observed_at TEXT NOT NULL,
          received_at TEXT NOT NULL,
          source_browser_profile TEXT NOT NULL,
          source_tab_group TEXT NOT NULL,
          payload_hash TEXT NOT NULL
            CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
          FOREIGN KEY(credential_id) REFERENCES telemetry_credentials(credential_id)
        ) STRICT;
        INSERT INTO telemetry_snapshots_v2 (
          snapshot_id, credential_id, client_id, advertiser_id, business_center_id,
          seller_mode, page_type, tiktok_account_id, campaign_id, campaign_ref,
          campaign_name, campaign_type, campaign_status, currency, schema_version,
          ui_schema_fingerprint, daily_budget_minor, total_budget_minor, cost_minor,
          net_cost_minor, policy_cap_minor, over_policy_cap, observed_at, received_at,
          source_browser_profile, source_tab_group, payload_hash
        )
        SELECT snapshot_id, credential_id, client_id, advertiser_id, business_center_id,
          seller_mode, page_type, tiktok_account_id, campaign_id, campaign_ref,
          campaign_name, campaign_type, campaign_status, currency, schema_version,
          ui_schema_fingerprint, daily_budget_minor, total_budget_minor, cost_minor,
          net_cost_minor, policy_cap_minor, over_policy_cap, observed_at, received_at,
          source_browser_profile, source_tab_group, payload_hash
        FROM telemetry_snapshots;
        DROP TABLE telemetry_snapshots;
        ALTER TABLE telemetry_snapshots_v2 RENAME TO telemetry_snapshots;
        COMMIT;
      `);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
    const violation = this.db.prepare('PRAGMA foreign_key_check').get();
    if (violation) throw new Error('Telemetry schema v2 migration failed foreign-key validation');
  }

  #backfillBudgetUpdatedAt() {
    const rows = this.db.prepare(`
      SELECT id, data_json FROM budget_requests WHERE updated_at IS NULL OR updated_at = ''
    `).all();
    const update = this.db.prepare('UPDATE budget_requests SET updated_at = ? WHERE id = ?');
    for (const row of rows) {
      const request = parseJson(row.data_json);
      update.run(isoTime(request.updatedAt ?? request.createdAt, 'budgetRequest.updatedAt'), row.id);
    }
  }

  #assertNoActiveRequestDuplicates() {
    const duplicate = this.db.prepare(`
      SELECT ad_account_id, campaign_id, COUNT(*) AS active_count
      FROM budget_requests
      WHERE state IN ('PENDING_INPUT', 'PENDING_APPROVAL', 'EXECUTING')
      GROUP BY ad_account_id, campaign_id
      HAVING COUNT(*) > 1
      LIMIT 1
    `).get();
    if (duplicate) {
      throw new DomainError(
        'ACTIVE_REQUEST_MIGRATION_CONFLICT',
        'Existing database contains more than one active request for an account/campaign',
        {
          adAccountId: duplicate.ad_account_id,
          campaignId: duplicate.campaign_id,
          activeCount: duplicate.active_count,
        },
      );
    }
  }

  close() {
    this.db.close();
  }

  #transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the domain/storage error that caused the rollback.
      }
      throw error;
    }
  }

  #insertAudit({ requestId = null, eventType, actorType, actorId = null, occurredAt, details = {} }) {
    const result = this.db.prepare(`
      INSERT INTO audit_events
        (request_id, event_type, actor_type, actor_id, occurred_at, details_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      requestId,
      requiredString(eventType, 'eventType'),
      requiredString(actorType, 'actorType'),
      actorId === null ? null : requiredString(actorId, 'actorId'),
      isoTime(occurredAt, 'occurredAt'),
      json(details, 'details'),
    );
    return Number(result.lastInsertRowid);
  }

  #insertRequest(request) {
    return this.db.prepare(`
      INSERT INTO budget_requests
        (id, state, version, agency_id, client_id, ad_account_id, campaign_id, expires_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      request.id,
      request.state,
      request.version,
      request.agencyId,
      request.clientId,
      request.adAccountId,
      request.campaignId,
      request.expiresAt,
      request.updatedAt,
      json(request, 'budgetRequest'),
    );
  }

  createBudgetRequest(value, { actorType = 'SYSTEM', actorId = null } = {}) {
    const request = hydrateBudgetRequest(value);
    try {
      return this.#transaction(() => {
        this.#insertRequest(request);
        this.#insertAudit({
          requestId: request.id,
          eventType: 'BUDGET_REQUEST_CREATED',
          actorType,
          actorId,
          occurredAt: request.createdAt,
          details: {
            state: request.state,
            adAccountId: request.adAccountId,
            campaignId: request.campaignId,
            currentBudgetMinor: request.currentBudgetMinor,
          },
        });
        return request;
      });
    } catch (error) {
      if (
        String(error.message).includes('UNIQUE constraint failed: budget_requests.id') ||
        this.getBudgetRequest(request.id)
      ) {
        throw new DomainError('DUPLICATE_REQUEST', 'Budget request id already exists', { requestId: request.id });
      }
      if (String(error.message).includes(
        'UNIQUE constraint failed: budget_requests.ad_account_id, budget_requests.campaign_id',
      )) {
        throw new DomainError(
          'ACTIVE_REQUEST_EXISTS',
          'An active budget request already exists for this ad account and campaign',
          { adAccountId: request.adAccountId, campaignId: request.campaignId },
        );
      }
      throw error;
    }
  }

  getBudgetRequest(id) {
    const row = this.db.prepare('SELECT data_json FROM budget_requests WHERE id = ?').get(
      requiredString(id, 'id'),
    );
    return row ? hydrateBudgetRequest(parseJson(row.data_json)) : null;
  }

  requireBudgetRequest(id) {
    const request = this.getBudgetRequest(id);
    if (!request) throw new DomainError('REQUEST_NOT_FOUND', 'Budget request was not found', { requestId: id });
    return request;
  }

  listBudgetRequests({ state, adAccountId, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be an integer between 1 and 1000');
    }
    const clauses = [];
    const parameters = [];
    if (state !== undefined) {
      clauses.push('state = ?');
      parameters.push(requiredString(state, 'state'));
    }
    if (adAccountId !== undefined) {
      clauses.push('ad_account_id = ?');
      parameters.push(requiredString(adAccountId, 'adAccountId'));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`
      SELECT data_json FROM budget_requests
      ${where}
      ORDER BY expires_at ASC, id ASC
      LIMIT ?
    `).all(...parameters, limit).map((row) => hydrateBudgetRequest(parseJson(row.data_json)));
  }

  getLatestBudgetRequest({ adAccountId, campaignId } = {}) {
    const row = this.db.prepare(`
      SELECT data_json
      FROM budget_requests
      WHERE ad_account_id = ? AND campaign_id = ?
      ORDER BY updated_at DESC, version DESC, id DESC
      LIMIT 1
    `).get(
      requiredString(adAccountId, 'adAccountId'),
      requiredString(campaignId, 'campaignId'),
    );
    return row ? hydrateBudgetRequest(parseJson(row.data_json)) : null;
  }

  #mutateRequest(id, transition, audit) {
    return this.#transaction(() => {
      const current = this.requireBudgetRequest(id);
      const next = transition(current);
      const result = this.db.prepare(`
        UPDATE budget_requests
        SET state = ?, version = ?, expires_at = ?, updated_at = ?, data_json = ?
        WHERE id = ? AND state = ? AND version = ?
      `).run(
        next.state,
        next.version,
        next.expiresAt,
        next.updatedAt,
        json(next, 'budgetRequest'),
        current.id,
        current.state,
        current.version,
      );
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Budget request changed concurrently', {
          requestId: current.id,
          expectedState: current.state,
          expectedVersion: current.version,
        });
      }
      this.#insertAudit({
        requestId: current.id,
        eventType: audit.eventType,
        actorType: audit.actorType,
        actorId: audit.actorId,
        occurredAt: next.updatedAt,
        details: {
          fromState: current.state,
          toState: next.state,
          version: next.version,
          ...(typeof audit.details === 'function' ? audit.details(current, next) : audit.details),
        },
      });
      return next;
    });
  }

  submitBudgetAmount(id, input) {
    return this.#mutateRequest(
      id,
      (request) => submitDomainAmount(request, input),
      {
        eventType: 'BUDGET_AMOUNT_SUBMITTED',
        actorType: 'LINE_USER',
        actorId: input?.actorLineUserId,
        details: { increaseMinor: input?.increaseMinor },
      },
    );
  }

  /** Atomic, single-use approval and execution claim. */
  claimBudgetRequestForExecution(id, input) {
    return this.#mutateRequest(
      id,
      (request) => beginBudgetExecution(request, input),
      {
        eventType: 'BUDGET_EXECUTION_CLAIMED',
        actorType: 'LINE_USER',
        actorId: input?.actorLineUserId,
        details: (_current, next) => ({
          executionId: next.execution.id,
          observedCurrentBudgetMinor: input?.observedCurrentBudgetMinor,
        }),
      },
    );
  }

  succeedBudgetRequest(id, input) {
    return this.#mutateRequest(
      id,
      (request) => succeedDomainRequest(request, input),
      {
        eventType: 'BUDGET_EXECUTION_SUCCEEDED',
        actorType: 'SYSTEM',
        actorId: null,
        details: { actualBudgetMinor: input?.actualBudgetMinor, platformReference: input?.platformReference ?? null },
      },
    );
  }

  failBudgetRequest(id, input) {
    return this.#mutateRequest(
      id,
      (request) => failDomainRequest(request, input),
      {
        eventType: 'BUDGET_EXECUTION_FAILED',
        actorType: 'SYSTEM',
        actorId: null,
        details: { code: input?.code, retryable: Boolean(input?.retryable) },
      },
    );
  }

  expireBudgetRequest(id, input = {}) {
    return this.#mutateRequest(
      id,
      (request) => expireDomainRequest(request, input),
      { eventType: 'BUDGET_REQUEST_EXPIRED', actorType: 'SYSTEM', actorId: null, details: {} },
    );
  }

  cancelBudgetRequest(id, input) {
    return this.#mutateRequest(
      id,
      (request) => cancelDomainRequest(request, input),
      {
        eventType: 'BUDGET_REQUEST_CANCELLED',
        actorType: 'LINE_USER',
        actorId: input?.actorLineUserId,
        details: { reason: input?.reason ?? 'Cancelled by operator' },
      },
    );
  }

  /**
   * Creates a one-time LINE pairing challenge. Callers must hash the displayed
   * code with SHA-256 before it crosses the repository boundary. Creating a
   * challenge revokes every older, still-unused challenge for the same client.
   */
  createLinePairing({ clientId, codeHash, createdAt, expiresAt } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedHash = sha256Hash(codeHash);
    const created = requiredIsoTime(createdAt, 'createdAt');
    const expires = requiredIsoTime(expiresAt, 'expiresAt');
    if (Date.parse(expires) <= Date.parse(created)) {
      throw new DomainError('INVALID_REQUEST', 'expiresAt must be later than createdAt', {
        field: 'expiresAt',
      });
    }

    return this.#transaction(() => {
      const newerOpenPairing = this.db.prepare(`
        SELECT id
        FROM line_pairing_tokens
        WHERE client_id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
          AND created_at > ?
        LIMIT 1
      `).get(normalizedClientId, created);
      if (newerOpenPairing) {
        throw new DomainError(
          'INVALID_REQUEST',
          'createdAt cannot be earlier than the current unused pairing',
          { field: 'createdAt', clientId: normalizedClientId },
        );
      }

      const reused = this.db.prepare(`
        SELECT 1 AS present
        FROM line_pairing_tokens
        WHERE client_id = ? AND code_hash = ?
      `).get(normalizedClientId, normalizedHash);
      if (reused) {
        throw new DomainError(
          'LINE_PAIRING_CODE_REUSED',
          'A pairing code may not be registered more than once for a client',
          { clientId: normalizedClientId },
        );
      }

      const invalidated = this.db.prepare(`
        UPDATE line_pairing_tokens
        SET invalidated_at = ?
        WHERE client_id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
          AND created_at <= ?
      `).run(created, normalizedClientId, created);
      const pairingId = randomUUID();
      this.db.prepare(`
        INSERT INTO line_pairing_tokens
          (id, client_id, code_hash, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(pairingId, normalizedClientId, normalizedHash, created, expires);

      const invalidatedCount = Number(invalidated.changes);
      this.#insertAudit({
        eventType: 'LINE_PAIRING_CREATED',
        actorType: 'SYSTEM',
        occurredAt: created,
        details: {
          pairingId,
          clientId: normalizedClientId,
          expiresAt: expires,
          invalidatedCount,
        },
      });
      return Object.freeze({
        created: true,
        pairingId,
        clientId: normalizedClientId,
        createdAt: created,
        expiresAt: expires,
        invalidatedCount,
      });
    });
  }

  /**
   * Consumes a matching challenge and authorizes the LINE user in one write
   * transaction. Hashes are intentionally absent from results, errors, and
   * audit records.
   */
  consumeLinePairing({ clientId, codeHash, lineUserId, consumedAt } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedHash = sha256Hash(codeHash);
    const normalizedLineUserId = requiredString(lineUserId, 'lineUserId');
    const at = requiredIsoTime(consumedAt, 'consumedAt');

    return this.#transaction(() => {
      const pairing = this.db.prepare(`
        SELECT id, created_at, expires_at, consumed_at,
               consumed_by_line_user_id, invalidated_at
        FROM line_pairing_tokens
        WHERE client_id = ? AND code_hash = ?
      `).get(normalizedClientId, normalizedHash);
      if (!pairing) {
        throw new DomainError('LINE_PAIRING_NOT_FOUND', 'Pairing code is not valid for this client', {
          clientId: normalizedClientId,
        });
      }
      if (pairing.consumed_at !== null) {
        throw new DomainError('LINE_PAIRING_ALREADY_CONSUMED', 'Pairing code has already been used', {
          clientId: normalizedClientId,
          pairingId: pairing.id,
        });
      }
      if (pairing.invalidated_at !== null) {
        throw new DomainError('LINE_PAIRING_INVALIDATED', 'Pairing code was replaced by a newer code', {
          clientId: normalizedClientId,
          pairingId: pairing.id,
        });
      }
      if (Date.parse(at) < Date.parse(pairing.created_at)) {
        throw new DomainError('INVALID_REQUEST', 'consumedAt cannot be earlier than createdAt', {
          field: 'consumedAt',
        });
      }
      if (Date.parse(at) >= Date.parse(pairing.expires_at)) {
        throw new DomainError('LINE_PAIRING_EXPIRED', 'Pairing code has expired', {
          clientId: normalizedClientId,
          pairingId: pairing.id,
          expiresAt: pairing.expires_at,
        });
      }

      const consumed = this.db.prepare(`
        UPDATE line_pairing_tokens
        SET consumed_at = ?, consumed_by_line_user_id = ?
        WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
          AND created_at <= ? AND expires_at > ?
      `).run(at, normalizedLineUserId, pairing.id, at, at);
      if (consumed.changes !== 1) {
        throw new DomainError(
          'CONCURRENT_MODIFICATION',
          'Pairing code changed while it was being consumed',
          { clientId: normalizedClientId, pairingId: pairing.id },
        );
      }

      const existingApprover = this.db.prepare(`
        SELECT active
        FROM line_approvers
        WHERE client_id = ? AND line_user_id = ?
      `).get(normalizedClientId, normalizedLineUserId);
      this.db.prepare(`
        INSERT INTO line_approvers
          (client_id, line_user_id, active, paired_at, updated_at)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(client_id, line_user_id) DO UPDATE SET
          active = 1,
          paired_at = excluded.paired_at,
          updated_at = excluded.updated_at
      `).run(normalizedClientId, normalizedLineUserId, at, at);

      this.#insertAudit({
        eventType: 'LINE_APPROVER_PAIRED',
        actorType: 'LINE_USER',
        actorId: normalizedLineUserId,
        occurredAt: at,
        details: {
          pairingId: pairing.id,
          clientId: normalizedClientId,
          alreadyActive: existingApprover?.active === 1,
        },
      });
      return Object.freeze({
        consumed: true,
        pairingId: pairing.id,
        clientId: normalizedClientId,
        lineUserId: normalizedLineUserId,
        consumedAt: at,
        approver: this.#getLineApprover(normalizedClientId, normalizedLineUserId),
      });
    });
  }

  #mapLineApprover(row) {
    return Object.freeze({
      clientId: row.client_id,
      lineUserId: row.line_user_id,
      active: row.active === 1,
      pairedAt: row.paired_at,
      updatedAt: row.updated_at,
    });
  }

  #getLineApprover(clientId, lineUserId) {
    const row = this.db.prepare(`
      SELECT client_id, line_user_id, active, paired_at, updated_at
      FROM line_approvers
      WHERE client_id = ? AND line_user_id = ?
    `).get(clientId, lineUserId);
    return row ? this.#mapLineApprover(row) : null;
  }

  listLineApprovers({ clientId } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    return this.db.prepare(`
      SELECT client_id, line_user_id, active, paired_at, updated_at
      FROM line_approvers
      WHERE client_id = ? AND active = 1
      ORDER BY line_user_id ASC
    `).all(normalizedClientId).map((row) => this.#mapLineApprover(row));
  }

  isLineApprover({ clientId, lineUserId } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedLineUserId = requiredString(lineUserId, 'lineUserId');
    const row = this.db.prepare(`
      SELECT 1 AS present
      FROM line_approvers
      WHERE client_id = ? AND line_user_id = ? AND active = 1
    `).get(normalizedClientId, normalizedLineUserId);
    return Boolean(row);
  }

  /**
   * Revokes one database-paired LINE approver and removes the durable work
   * that was still waiting on that user's authority. Configured approvers are
   * deliberately handled by the HTTP boundary because they cannot be revoked
   * by changing database state.
   */
  revokeLineApprover({ clientId, lineUserId, revokedAt } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedLineUserId = requiredString(lineUserId, 'lineUserId');
    const at = requiredIsoTime(revokedAt, 'revokedAt');

    return this.#transaction(() => {
      const existing = this.#getLineApprover(normalizedClientId, normalizedLineUserId);
      if (!existing) {
        throw new DomainError(
          'LINE_APPROVER_NOT_FOUND',
          'LINE approver is not paired for this client',
          { clientId: normalizedClientId },
        );
      }

      const approver = this.db.prepare(`
        UPDATE line_approvers
        SET active = 0, updated_at = ?
        WHERE client_id = ? AND line_user_id = ? AND active = 1
      `).run(at, normalizedClientId, normalizedLineUserId);
      const reports = this.db.prepare(`
        UPDATE report_subscriptions
        SET enabled = 0, updated_at = ?
        WHERE client_id = ? AND line_user_id = ? AND enabled = 1
      `).run(at, normalizedClientId, normalizedLineUserId);
      const coupons = this.db.prepare(`
        UPDATE coupon_schedules
        SET status = 'CANCELLED', updated_at = ?
        WHERE client_id = ? AND line_user_id = ? AND status = 'PENDING'
      `).run(at, normalizedClientId, normalizedLineUserId);
      const controls = this.db.prepare(`
        UPDATE campaign_control_requests
        SET state = 'CANCELLED', version = version + 1, updated_at = ?
        WHERE client_id = ?
          AND requested_by_line_user_id = ?
          AND state = 'PENDING_CONFIRMATION'
      `).run(at, normalizedClientId, normalizedLineUserId);
      const autoBoostOccurrences = this.db.prepare(`
        UPDATE auto_boost_occurrences
        SET status = 'CANCELLED', lease_token = NULL, lease_expires_at = NULL,
            updated_at = ?, completed_at = ?
        WHERE client_id = ? AND status = 'PENDING'
          AND EXISTS (
            SELECT 1
            FROM auto_boost_profiles profile
            WHERE profile.client_id = auto_boost_occurrences.client_id
              AND profile.owner_line_user_id = ?
          )
          AND (
            phase = 'BOOST'
            OR NOT EXISTS (
              SELECT 1
              FROM auto_boost_occurrences matching_boost
              WHERE matching_boost.client_id = auto_boost_occurrences.client_id
                AND matching_boost.revision = auto_boost_occurrences.revision
                AND matching_boost.activation_generation = auto_boost_occurrences.activation_generation
                AND matching_boost.local_date = auto_boost_occurrences.local_date
                AND matching_boost.block_index = auto_boost_occurrences.block_index
                AND matching_boost.phase = 'BOOST'
                AND matching_boost.status IN (
                  'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
                )
            )
          )
      `).run(at, at, normalizedClientId, normalizedLineUserId);
      const autoBoostProfiles = this.db.prepare(`
        UPDATE auto_boost_profiles
        SET enabled = 0, updated_at = ?
        WHERE client_id = ? AND owner_line_user_id = ? AND enabled = 1
      `).run(at, normalizedClientId, normalizedLineUserId);

      const counts = Object.freeze({
        approversRevoked: Number(approver.changes),
        reportSubscriptionsDisabled: Number(reports.changes),
        couponSchedulesCancelled: Number(coupons.changes),
        campaignControlRequestsCancelled: Number(controls.changes),
        autoBoostProfilesDisabled: Number(autoBoostProfiles.changes),
        autoBoostOccurrencesCancelled: Number(autoBoostOccurrences.changes),
      });
      if (autoBoostProfiles.changes > 0 || autoBoostOccurrences.changes > 0) {
        this.#insertAudit({
          eventType: 'AUTO_BOOST_PROFILE_DISABLED',
          actorType: 'ADMIN',
          occurredAt: at,
          details: {
            clientId: normalizedClientId,
            reason: 'LINE_APPROVER_REVOKED',
            cancelledOccurrenceCount: Number(autoBoostOccurrences.changes),
          },
        });
      }
      this.#insertAudit({
        eventType: 'LINE_APPROVER_REVOKED',
        actorType: 'ADMIN',
        occurredAt: at,
        details: {
          clientId: normalizedClientId,
          lineUserId: normalizedLineUserId,
          ...counts,
        },
      });

      return Object.freeze({
        clientId: normalizedClientId,
        lineUserId: normalizedLineUserId,
        revokedAt: at,
        counts,
        approver: this.#getLineApprover(normalizedClientId, normalizedLineUserId),
      });
    });
  }

  /**
   * Creates a short-lived, single-use bootstrap code for one Chrome telemetry
   * client. Only the SHA-256 hash crosses the storage boundary. Creating a new
   * challenge invalidates any older unused challenge for the same client.
   */
  createTelemetryEnrollment({
    clientId,
    codeHash,
    browserProfile,
    tabGroup,
    businessCenterId,
    sellerMode,
    pageType,
    createdAt,
    expiresAt,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedHash = sha256Hash(codeHash);
    const normalizedProfile = requiredString(browserProfile, 'browserProfile');
    const normalizedTabGroup = requiredString(tabGroup, 'tabGroup');
    const normalizedBusinessCenterId = requiredString(businessCenterId, 'businessCenterId');
    const normalizedSellerMode = requiredString(sellerMode, 'sellerMode');
    const normalizedPageType = requiredString(pageType, 'pageType');
    const created = requiredIsoTime(createdAt, 'createdAt');
    const expires = requiredIsoTime(expiresAt, 'expiresAt');
    if (Date.parse(expires) <= Date.parse(created)) {
      throw new DomainError('INVALID_REQUEST', 'expiresAt must be later than createdAt');
    }

    return this.#transaction(() => {
      const invalidated = this.db.prepare(`
        UPDATE telemetry_enrollments
        SET invalidated_at = ?
        WHERE client_id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
      `).run(created, normalizedClientId);
      const enrollmentId = `te_${randomUUID()}`;
      this.db.prepare(`
        INSERT INTO telemetry_enrollments
          (id, client_id, code_hash, browser_profile, tab_group,
           business_center_id, seller_mode, page_type, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        enrollmentId,
        normalizedClientId,
        normalizedHash,
        normalizedProfile,
        normalizedTabGroup,
        normalizedBusinessCenterId,
        normalizedSellerMode,
        normalizedPageType,
        created,
        expires,
      );
      this.#insertAudit({
        eventType: 'TELEMETRY_ENROLLMENT_CREATED',
        actorType: 'ADMIN',
        occurredAt: created,
        details: {
          enrollmentId,
          clientId: normalizedClientId,
          expiresAt: expires,
          invalidatedCount: Number(invalidated.changes),
        },
      });
      return Object.freeze({
        enrollmentId,
        clientId: normalizedClientId,
        browserProfile: normalizedProfile,
        tabGroup: normalizedTabGroup,
        businessCenterId: normalizedBusinessCenterId,
        sellerMode: normalizedSellerMode,
        pageType: normalizedPageType,
        createdAt: created,
        expiresAt: expires,
        invalidatedCount: Number(invalidated.changes),
      });
    });
  }

  #mapTelemetryCredential(row) {
    return Object.freeze({
      credentialId: row.credential_id,
      clientId: row.client_id,
      installationId: row.installation_id,
      publicKeyJwk: Object.freeze(parseJson(row.public_key_jwk)),
      browserProfile: row.browser_profile,
      tabGroup: row.tab_group,
      businessCenterId: row.business_center_id,
      sellerMode: row.seller_mode,
      pageType: row.page_type,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    });
  }

  getTelemetryCredential(credentialId) {
    const row = this.db.prepare(`
      SELECT credential_id, client_id, installation_id, public_key_jwk,
             browser_profile, tab_group, business_center_id, seller_mode,
             page_type, created_at, revoked_at
      FROM telemetry_credentials
      WHERE credential_id = ?
    `).get(requiredString(credentialId, 'credentialId'));
    return row ? this.#mapTelemetryCredential(row) : null;
  }

  /**
   * Exchanges one bootstrap hash for a public-key credential. The extension's
   * private P-256 key never leaves Chrome. Re-enrolling a client revokes its
   * prior collector atomically, preventing competing latest snapshots.
   */
  consumeTelemetryEnrollment({
    clientId,
    codeHash,
    installationId,
    publicKeyJwk,
    consumedAt,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedHash = sha256Hash(codeHash);
    const normalizedInstallationId = requiredString(installationId, 'installationId');
    const publicKeyJson = json(publicKeyJwk, 'publicKeyJwk');
    const at = requiredIsoTime(consumedAt, 'consumedAt');

    return this.#transaction(() => {
      const enrollment = this.db.prepare(`
        SELECT id, browser_profile, tab_group, business_center_id, seller_mode,
               page_type, created_at, expires_at,
               consumed_at, invalidated_at
        FROM telemetry_enrollments
        WHERE client_id = ? AND code_hash = ?
      `).get(normalizedClientId, normalizedHash);
      if (
        !enrollment ||
        enrollment.consumed_at !== null ||
        enrollment.invalidated_at !== null ||
        Date.parse(at) < Date.parse(enrollment.created_at) ||
        Date.parse(at) >= Date.parse(enrollment.expires_at)
      ) {
        throw new DomainError(
          'TELEMETRY_ENROLLMENT_INVALID',
          'Telemetry enrollment code is invalid or expired',
          { clientId: normalizedClientId },
        );
      }
      const consumed = this.db.prepare(`
        UPDATE telemetry_enrollments
        SET consumed_at = ?
        WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
          AND created_at <= ? AND expires_at > ?
      `).run(at, enrollment.id, at, at);
      if (consumed.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Telemetry enrollment changed concurrently');
      }

      const revoked = this.db.prepare(`
        UPDATE telemetry_credentials
        SET revoked_at = ?
        WHERE client_id = ? AND revoked_at IS NULL
      `).run(at, normalizedClientId);
      const credentialId = `tc_${randomUUID()}`;
      this.db.prepare(`
        INSERT INTO telemetry_credentials
          (credential_id, client_id, installation_id, public_key_jwk,
           browser_profile, tab_group, business_center_id, seller_mode,
           page_type, created_at, enrollment_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        credentialId,
        normalizedClientId,
        normalizedInstallationId,
        publicKeyJson,
        enrollment.browser_profile,
        enrollment.tab_group,
        enrollment.business_center_id,
        enrollment.seller_mode,
        enrollment.page_type,
        at,
        enrollment.id,
      );
      this.#insertAudit({
        eventType: 'TELEMETRY_CREDENTIAL_ENROLLED',
        actorType: 'CHROME_EXTENSION',
        actorId: credentialId,
        occurredAt: at,
        details: {
          enrollmentId: enrollment.id,
          clientId: normalizedClientId,
          installationId: normalizedInstallationId,
          replacedCredentialCount: Number(revoked.changes),
        },
      });
      return this.getTelemetryCredential(credentialId);
    });
  }

  #mapTelemetrySnapshot(row) {
    return Object.freeze({
      snapshotId: row.snapshot_id,
      clientId: row.client_id,
      advertiserId: row.advertiser_id,
      businessCenterId: row.business_center_id,
      sellerMode: row.seller_mode,
      pageType: row.page_type,
      tiktokAccountId: row.tiktok_account_id,
      campaignId: row.campaign_id,
      campaignRef: row.campaign_ref,
      campaignName: row.campaign_name,
      campaignType: row.campaign_type,
      campaignStatus: row.campaign_status,
      currency: row.currency,
      schemaVersion: row.schema_version,
      uiSchemaFingerprint: row.ui_schema_fingerprint,
      dailyBudgetMinor: row.daily_budget_minor,
      totalBudgetMinor: row.total_budget_minor,
      costMinor: row.cost_minor,
      netCostMinor: row.net_cost_minor,
      grossRevenueMinor: row.gross_revenue_minor,
      grossRoiMilli: row.gross_roi_milli,
      netRevenueMinor: row.net_revenue_minor,
      netRoiMilli: row.net_roi_milli,
      gmvMinor: row.gmv_minor,
      observedAt: row.observed_at,
      receivedAt: row.received_at,
      source: Object.freeze({
        browserProfile: row.source_browser_profile,
        tabGroup: row.source_tab_group,
      }),
      policy: Object.freeze({
        maxDailyBudgetMinor: row.policy_cap_minor,
        overDailyBudgetCap: row.over_policy_cap === 1,
      }),
    });
  }

  #telemetrySnapshotSelect() {
    return `
      SELECT snapshot_id, client_id, advertiser_id, business_center_id,
             seller_mode, page_type, tiktok_account_id, campaign_id,
             campaign_ref, campaign_name, campaign_type, campaign_status,
             currency, schema_version, ui_schema_fingerprint,
             daily_budget_minor, total_budget_minor, cost_minor, net_cost_minor,
             gross_revenue_minor, gross_roi_milli, net_revenue_minor,
             net_roi_milli, gmv_minor,
             policy_cap_minor, over_policy_cap, observed_at, received_at,
             source_browser_profile, source_tab_group
      FROM telemetry_snapshots
    `;
  }

  getTelemetrySnapshot(snapshotId) {
    const row = this.db.prepare(`${this.#telemetrySnapshotSelect()} WHERE snapshot_id = ?`)
      .get(requiredString(snapshotId, 'snapshotId'));
    return row ? this.#mapTelemetrySnapshot(row) : null;
  }

  isTelemetrySnapshotCredentialActive(snapshotId) {
    const row = this.db.prepare(`
      SELECT c.revoked_at
      FROM telemetry_snapshots s
      JOIN telemetry_credentials c ON c.credential_id = s.credential_id
      WHERE s.snapshot_id = ?
    `).get(requiredString(snapshotId, 'snapshotId'));
    return row ? row.revoked_at === null : null;
  }

  getLatestTelemetry({ clientId } = {}) {
    const row = this.db.prepare(`
      ${this.#telemetrySnapshotSelect()}
      WHERE snapshot_id = (
        SELECT snapshot_id FROM telemetry_latest WHERE client_id = ?
      )
    `).get(requiredString(clientId, 'clientId'));
    return row ? this.#mapTelemetrySnapshot(row) : null;
  }

  listLatestTelemetry({ clientId, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be an integer between 1 and 1000');
    }
    const where = clientId === undefined ? '' : 'WHERE l.client_id = ?';
    const parameters = clientId === undefined ? [] : [requiredString(clientId, 'clientId')];
    return this.db.prepare(`
      SELECT s.snapshot_id, s.client_id, s.advertiser_id, s.business_center_id,
             s.seller_mode, s.page_type, s.tiktok_account_id, s.campaign_id,
             s.campaign_ref, s.campaign_name, s.campaign_type, s.campaign_status,
             s.currency, s.schema_version, s.ui_schema_fingerprint,
             s.daily_budget_minor, s.total_budget_minor, s.cost_minor, s.net_cost_minor,
             s.gross_revenue_minor, s.gross_roi_milli, s.net_revenue_minor,
             s.net_roi_milli, s.gmv_minor,
             s.policy_cap_minor, s.over_policy_cap, s.observed_at, s.received_at,
             s.source_browser_profile, s.source_tab_group
      FROM telemetry_latest l
      JOIN telemetry_snapshots s ON s.snapshot_id = l.snapshot_id
      ${where}
      ORDER BY s.observed_at DESC, s.client_id ASC
      LIMIT ?
    `).all(...parameters, limit).map((row) => this.#mapTelemetrySnapshot(row));
  }

  listTelemetrySnapshots({ clientId, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be an integer between 1 and 1000');
    }
    const where = clientId === undefined ? '' : 'WHERE client_id = ?';
    const parameters = clientId === undefined ? [] : [requiredString(clientId, 'clientId')];
    return this.db.prepare(`
      ${this.#telemetrySnapshotSelect()}
      ${where}
      ORDER BY observed_at DESC, received_at DESC, snapshot_id DESC
      LIMIT ?
    `).all(...parameters, limit).map((row) => this.#mapTelemetrySnapshot(row));
  }

  getTelemetryAlertEvaluation(snapshotId) {
    const row = this.db.prepare(`
      SELECT snapshot_id, status, request_id, evaluated_at, details_json
      FROM telemetry_alert_evaluations
      WHERE snapshot_id = ?
    `).get(requiredString(snapshotId, 'snapshotId'));
    if (!row) return null;
    return Object.freeze({
      snapshotId: row.snapshot_id,
      status: row.status,
      requestId: row.request_id,
      evaluatedAt: row.evaluated_at,
      details: parseJson(row.details_json),
    });
  }

  recordTelemetryAlertEvaluation({ snapshotId, status, requestId = null, evaluatedAt, details = {} } = {}) {
    const normalizedSnapshotId = requiredString(snapshotId, 'snapshotId');
    const normalizedStatus = requiredString(status, 'status');
    const at = requiredIsoTime(evaluatedAt, 'evaluatedAt');
    return this.#transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO telemetry_alert_evaluations
          (snapshot_id, status, request_id, evaluated_at, details_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        normalizedSnapshotId,
        normalizedStatus,
        requestId === null ? null : requiredString(requestId, 'requestId'),
        at,
        json(details, 'details'),
      );
      return this.getTelemetryAlertEvaluation(normalizedSnapshotId);
    });
  }

  /**
   * Records a verified snapshot and one request nonce atomically. The latest
   * pointer advances only by observation time; an older collector retry is
   * retained for audit but cannot roll monitoring state backwards.
   */
  recordTelemetrySnapshot({
    snapshot,
    credentialId,
    nonce,
    payloadHash,
    receivedAt,
    pruneNoncesBefore,
  } = {}) {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new DomainError('INVALID_REQUEST', 'snapshot must be an object');
    }
    const normalizedCredentialId = requiredString(credentialId, 'credentialId');
    const normalizedNonce = requiredString(nonce, 'nonce');
    const normalizedHash = sha256Hash(payloadHash, 'payloadHash');
    const received = requiredIsoTime(receivedAt, 'receivedAt');
    const pruneBefore = requiredIsoTime(pruneNoncesBefore, 'pruneNoncesBefore');

    return this.#transaction(() => {
      const credential = this.getTelemetryCredential(normalizedCredentialId);
      if (!credential || credential.revokedAt !== null || credential.clientId !== snapshot.clientId) {
        throw new DomainError('TELEMETRY_CREDENTIAL_REVOKED', 'Telemetry credential is not active');
      }
      this.db.prepare('DELETE FROM telemetry_nonces WHERE received_at < ?').run(pruneBefore);
      const nonceResult = this.db.prepare(`
        INSERT OR IGNORE INTO telemetry_nonces (credential_id, nonce, received_at)
        VALUES (?, ?, ?)
      `).run(normalizedCredentialId, normalizedNonce, received);
      if (nonceResult.changes !== 1) {
        throw new DomainError('TELEMETRY_REPLAY', 'Telemetry nonce has already been used');
      }

      const existing = this.db.prepare(`
        SELECT payload_hash FROM telemetry_snapshots WHERE snapshot_id = ?
      `).get(requiredString(snapshot.snapshotId, 'snapshot.snapshotId'));
      if (existing) {
        if (existing.payload_hash !== normalizedHash) {
          throw new DomainError(
            'TELEMETRY_SNAPSHOT_CONFLICT',
            'snapshotId was already used for a different payload',
          );
        }
        return Object.freeze({
          accepted: true,
          duplicate: true,
          latest: this.getLatestTelemetry({ clientId: snapshot.clientId })?.snapshotId === snapshot.snapshotId,
          snapshot: this.getTelemetrySnapshot(snapshot.snapshotId),
        });
      }

      this.db.prepare(`
        INSERT INTO telemetry_snapshots
          (snapshot_id, credential_id, client_id, advertiser_id, business_center_id,
           seller_mode, page_type, tiktok_account_id, campaign_id, campaign_ref,
           campaign_name, campaign_type, campaign_status, currency,
           schema_version, ui_schema_fingerprint, daily_budget_minor,
           total_budget_minor, cost_minor, net_cost_minor, gross_revenue_minor,
           gross_roi_milli, net_revenue_minor, net_roi_milli, gmv_minor,
           policy_cap_minor, over_policy_cap, observed_at, received_at,
           source_browser_profile, source_tab_group, payload_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        snapshot.snapshotId,
        normalizedCredentialId,
        snapshot.clientId,
        snapshot.advertiserId,
        snapshot.businessCenterId,
        snapshot.sellerMode,
        snapshot.pageType,
        snapshot.tiktokAccountId,
        snapshot.campaignId,
        snapshot.campaignRef,
        snapshot.campaignName,
        snapshot.campaignType,
        snapshot.campaignStatus,
        snapshot.currency,
        snapshot.schemaVersion,
        snapshot.uiSchemaFingerprint,
        safeMinor(snapshot.dailyBudgetMinor, 'snapshot.dailyBudgetMinor', { positive: true }),
        safeMinor(snapshot.totalBudgetMinor, 'snapshot.totalBudgetMinor', { positive: true }),
        safeMinor(snapshot.costMinor, 'snapshot.costMinor'),
        safeMinor(snapshot.netCostMinor, 'snapshot.netCostMinor'),
        snapshot.grossRevenueMinor == null ? null : safeMinor(snapshot.grossRevenueMinor, 'snapshot.grossRevenueMinor'),
        snapshot.grossRoiMilli == null ? null : safeMinor(snapshot.grossRoiMilli, 'snapshot.grossRoiMilli'),
        snapshot.netRevenueMinor == null ? null : safeMinor(snapshot.netRevenueMinor, 'snapshot.netRevenueMinor'),
        snapshot.netRoiMilli == null ? null : safeMinor(snapshot.netRoiMilli, 'snapshot.netRoiMilli'),
        snapshot.gmvMinor == null ? null : safeMinor(snapshot.gmvMinor, 'snapshot.gmvMinor'),
        safeMinor(snapshot.policy?.maxDailyBudgetMinor, 'snapshot.policy.maxDailyBudgetMinor', { positive: true }),
        snapshot.policy?.overDailyBudgetCap === true ? 1 : 0,
        requiredIsoTime(snapshot.observedAt, 'snapshot.observedAt'),
        received,
        requiredString(snapshot.source?.browserProfile, 'snapshot.source.browserProfile'),
        requiredString(snapshot.source?.tabGroup, 'snapshot.source.tabGroup'),
        normalizedHash,
      );

      this.db.prepare(`
        INSERT INTO telemetry_latest (client_id, snapshot_id, observed_at, received_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          snapshot_id = excluded.snapshot_id,
          observed_at = excluded.observed_at,
          received_at = excluded.received_at
        WHERE excluded.observed_at > telemetry_latest.observed_at
           OR (
             excluded.observed_at = telemetry_latest.observed_at
             AND excluded.received_at > telemetry_latest.received_at
           )
      `).run(snapshot.clientId, snapshot.snapshotId, snapshot.observedAt, received);
      const isLatest = this.getLatestTelemetry({ clientId: snapshot.clientId })?.snapshotId === snapshot.snapshotId;
      this.#insertAudit({
        eventType: isLatest ? 'CHROME_TELEMETRY_ACCEPTED' : 'CHROME_TELEMETRY_OLDER_ACCEPTED',
        actorType: 'CHROME_EXTENSION',
        actorId: normalizedCredentialId,
        occurredAt: received,
        details: {
          snapshotId: snapshot.snapshotId,
          clientId: snapshot.clientId,
          advertiserId: snapshot.advertiserId,
          businessCenterId: snapshot.businessCenterId,
          campaignId: snapshot.campaignId,
          campaignRef: snapshot.campaignRef,
          dailyBudgetMinor: snapshot.dailyBudgetMinor,
          totalBudgetMinor: snapshot.totalBudgetMinor,
          costMinor: snapshot.costMinor,
          netCostMinor: snapshot.netCostMinor,
          grossRevenueMinor: snapshot.grossRevenueMinor ?? null,
          grossRoiMilli: snapshot.grossRoiMilli ?? null,
          netRevenueMinor: snapshot.netRevenueMinor ?? null,
          netRoiMilli: snapshot.netRoiMilli ?? null,
          gmvMinor: snapshot.gmvMinor ?? null,
          observedAt: snapshot.observedAt,
          latest: isLatest,
        },
      });
      return Object.freeze({
        accepted: true,
        duplicate: false,
        latest: isLatest,
        snapshot: this.getTelemetrySnapshot(snapshot.snapshotId),
      });
    });
  }

  #mapExecutionJob(row) {
    return Object.freeze({
      requestId: row.request_id,
      actorLineUserId: row.actor_line_user_id,
      status: row.status,
      createdAt: row.created_at,
      availableAt: row.available_at,
      completedAt: row.completed_at,
      attemptCount: row.attempt_count,
      leaseToken: row.lease_token,
      leaseExpiresAt: row.lease_expires_at,
      lastAttemptAt: row.last_attempt_at,
      error: parseJson(row.error_json),
    });
  }

  getExecutionJob(requestId) {
    const row = this.db.prepare(`
      SELECT request_id, actor_line_user_id, status, created_at, available_at,
             completed_at, attempt_count, lease_token, lease_expires_at,
             last_attempt_at, error_json
      FROM execution_jobs
      WHERE request_id = ?
    `).get(requiredString(requestId, 'requestId'));
    return row ? this.#mapExecutionJob(row) : null;
  }

  /**
   * Add one durable execution job per budget request. Repeating the call is an
   * idempotent read of the first job and never changes its actor or schedule.
   */
  enqueueExecutionJob({ requestId, actorLineUserId, createdAt } = {}) {
    const normalizedRequestId = requiredString(requestId, 'requestId');
    const normalizedActor = requiredString(actorLineUserId, 'actorLineUserId');
    const at = isoTime(createdAt, 'createdAt');
    return this.#transaction(() => {
      const existing = this.getExecutionJob(normalizedRequestId);
      if (existing) return { enqueued: false, job: existing };

      const request = this.requireBudgetRequest(normalizedRequestId);
      if (
        request.metadata?.telemetryOnly === true
        || request.metadata?.executionMode === 'APPROVAL_ONLY'
      ) {
        throw new DomainError(
          'TELEMETRY_ONLY_REQUEST',
          'Telemetry approval-only requests cannot be queued for execution',
          { requestId: normalizedRequestId },
        );
      }
      if (!request.authorizedLineUserIds.includes(normalizedActor)) {
        throw new DomainError(
          'UNAUTHORIZED_APPROVER',
          'LINE user is not authorized for this budget request',
          { requestId: normalizedRequestId },
        );
      }
      const result = this.db.prepare(`
        INSERT OR IGNORE INTO execution_jobs
          (request_id, actor_line_user_id, status, created_at, available_at)
        VALUES (?, ?, 'PENDING', ?, ?)
      `).run(normalizedRequestId, normalizedActor, at, at);
      if (result.changes !== 1) {
        // BEGIN IMMEDIATE serializes writers, but retaining this branch makes
        // the method safe if SQLite locking semantics are changed later.
        return { enqueued: false, job: this.getExecutionJob(normalizedRequestId) };
      }
      this.#insertAudit({
        requestId: normalizedRequestId,
        eventType: 'EXECUTION_JOB_ENQUEUED',
        actorType: 'LINE_USER',
        actorId: normalizedActor,
        occurredAt: at,
        details: { availableAt: at },
      });
      return { enqueued: true, job: this.getExecutionJob(normalizedRequestId) };
    });
  }

  #claimExecutionJobInTransaction(requestId, claimedAt, leaseDurationMs) {
    const current = this.getExecutionJob(requestId);
    if (!current) {
      throw new DomainError('EXECUTION_JOB_NOT_FOUND', 'Execution job was not found', { requestId });
    }
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(Date.parse(claimedAt) + leaseDurationMs).toISOString();
    const result = this.db.prepare(`
      UPDATE execution_jobs
      SET status = 'PROCESSING',
          attempt_count = attempt_count + 1,
          lease_token = ?,
          lease_expires_at = ?,
          last_attempt_at = ?
      WHERE request_id = ?
        AND (
          (status = 'PENDING' AND available_at <= ?)
          OR (status = 'PROCESSING' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
        )
    `).run(leaseToken, leaseExpiresAt, claimedAt, requestId, claimedAt, claimedAt);
    if (result.changes !== 1) {
      throw new DomainError('CONCURRENT_MODIFICATION', 'Execution job changed concurrently', {
        requestId,
      });
    }

    const job = this.getExecutionJob(requestId);
    this.#insertAudit({
      requestId,
      eventType: current.status === 'PROCESSING'
        ? 'EXECUTION_JOB_LEASE_RECLAIMED'
        : current.attemptCount > 0
          ? 'EXECUTION_JOB_RETRY_CLAIMED'
          : 'EXECUTION_JOB_CLAIMED',
      actorType: 'SYSTEM',
      occurredAt: claimedAt,
      details: {
        attemptCount: job.attemptCount,
        leaseExpiresAt,
        priorStatus: current.status,
        priorLeaseExpiresAt: current.leaseExpiresAt,
      },
    });
    return { claimed: true, job };
  }

  /**
   * Claim the oldest available job with a unique fencing token. An abandoned
   * PROCESSING job becomes eligible as soon as its lease expires.
   */
  claimNextExecutionJob({ claimedAt, leaseDurationMs } = {}) {
    const at = isoTime(claimedAt, 'claimedAt');
    const duration = leaseDuration(leaseDurationMs);
    return this.#transaction(() => {
      const row = this.db.prepare(`
        SELECT request_id
        FROM execution_jobs
        WHERE (status = 'PENDING' AND available_at <= ?)
           OR (status = 'PROCESSING' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
        ORDER BY
          CASE WHEN status = 'PROCESSING' THEN lease_expires_at ELSE available_at END ASC,
          created_at ASC,
          request_id ASC
        LIMIT 1
      `).get(at, at);
      if (!row) return null;
      return this.#claimExecutionJobInTransaction(row.request_id, at, duration);
    });
  }

  #requireActiveExecutionLease({ requestId, leaseToken, at, action }) {
    const job = this.getExecutionJob(requestId);
    if (!job) {
      throw new DomainError('EXECUTION_JOB_NOT_FOUND', 'Execution job was not found', { requestId });
    }
    if (job.status === 'COMPLETED') {
      throw new DomainError('EXECUTION_JOB_ALREADY_COMPLETED', 'Execution job is already completed', {
        requestId,
      });
    }
    if (job.status !== 'PROCESSING') {
      throw new DomainError('EXECUTION_JOB_NOT_PROCESSING', `Execution job cannot be ${action}`, {
        requestId,
        status: job.status,
      });
    }
    if (job.leaseToken !== leaseToken) {
      throw new DomainError(
        'EXECUTION_JOB_LEASE_MISMATCH',
        'Execution job lease belongs to another worker',
        { requestId },
      );
    }
    if (job.leaseExpiresAt === null || Date.parse(job.leaseExpiresAt) <= Date.parse(at)) {
      throw new DomainError('EXECUTION_JOB_LEASE_EXPIRED', 'Execution job lease has expired', {
        requestId,
        leaseExpiresAt: job.leaseExpiresAt,
        at,
      });
    }
    return job;
  }

  /** Complete a job only while holding its current, unexpired fencing token. */
  completeExecutionJob({ requestId, leaseToken, completedAt } = {}) {
    const normalizedRequestId = requiredString(requestId, 'requestId');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const at = isoTime(completedAt, 'completedAt');
    return this.#transaction(() => {
      const current = this.#requireActiveExecutionLease({
        requestId: normalizedRequestId,
        leaseToken: normalizedLeaseToken,
        at,
        action: 'completed',
      });
      const result = this.db.prepare(`
        UPDATE execution_jobs
        SET status = 'COMPLETED', completed_at = ?, lease_token = NULL,
            lease_expires_at = NULL, error_json = NULL
        WHERE request_id = ? AND status = 'PROCESSING'
          AND lease_token = ? AND lease_expires_at > ?
      `).run(at, normalizedRequestId, normalizedLeaseToken, at);
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Execution job changed concurrently', {
          requestId: normalizedRequestId,
        });
      }
      this.#insertAudit({
        requestId: normalizedRequestId,
        eventType: 'EXECUTION_JOB_COMPLETED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: { attemptCount: current.attemptCount },
      });
      return this.getExecutionJob(normalizedRequestId);
    });
  }

  /**
   * Release a failed attempt back to PENDING with an explicit retry time. The
   * current unexpired lease token is required, fencing stale workers out.
   */
  releaseExecutionJob({
    requestId,
    leaseToken,
    availableAt,
    error = null,
    releasedAt,
  } = {}) {
    const normalizedRequestId = requiredString(requestId, 'requestId');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const retryAt = isoTime(availableAt, 'availableAt');
    const at = isoTime(releasedAt, 'releasedAt');
    const errorJson = json(error, 'error');
    return this.#transaction(() => {
      const current = this.#requireActiveExecutionLease({
        requestId: normalizedRequestId,
        leaseToken: normalizedLeaseToken,
        at,
        action: 'released',
      });
      const result = this.db.prepare(`
        UPDATE execution_jobs
        SET status = 'PENDING', available_at = ?, lease_token = NULL,
            lease_expires_at = NULL, error_json = ?
        WHERE request_id = ? AND status = 'PROCESSING'
          AND lease_token = ? AND lease_expires_at > ?
      `).run(retryAt, errorJson, normalizedRequestId, normalizedLeaseToken, at);
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Execution job changed concurrently', {
          requestId: normalizedRequestId,
        });
      }
      this.#insertAudit({
        requestId: normalizedRequestId,
        eventType: 'EXECUTION_JOB_RETRY_SCHEDULED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: { attemptCount: current.attemptCount, availableAt: retryAt, error },
      });
      return this.getExecutionJob(normalizedRequestId);
    });
  }

  /** Alias for callers that describe releasing a failed attempt as retrying. */
  retryExecutionJob(input) {
    return this.releaseExecutionJob(input);
  }

  /**
   * Durably records the first sanitized representation of an event. A replay
   * never overwrites that payload. Call claimWebhookEvent for both new events
   * and redeliveries; isNew alone is not a processing decision.
   */
  recordWebhookEvent({ provider, eventId, payload = {}, receivedAt } = {}) {
    const normalizedProvider = requiredString(provider, 'provider');
    const normalizedEventId = requiredString(eventId, 'eventId');
    const at = isoTime(receivedAt, 'receivedAt');
    const payloadJson = json(payload, 'payload');
    return this.#transaction(() => {
      const result = this.db.prepare(`
        INSERT OR IGNORE INTO webhook_events
          (provider, event_id, status, received_at, payload_json)
        VALUES (?, ?, 'RECEIVED', ?, ?)
      `).run(normalizedProvider, normalizedEventId, at, payloadJson);
      const isNew = result.changes === 1;
      this.#insertAudit({
        eventType: isNew ? 'WEBHOOK_RECEIVED' : 'WEBHOOK_REDELIVERY_RECEIVED',
        actorType: 'WEBHOOK',
        actorId: normalizedProvider,
        occurredAt: at,
        details: { provider: normalizedProvider, eventId: normalizedEventId },
      });
      return { isNew, event: this.getWebhookEvent(normalizedProvider, normalizedEventId) };
    });
  }

  hasWebhookEvent(provider, eventId) {
    const row = this.db.prepare(`
      SELECT 1 AS present FROM webhook_events WHERE provider = ? AND event_id = ?
    `).get(requiredString(provider, 'provider'), requiredString(eventId, 'eventId'));
    return Boolean(row);
  }

  getWebhookEvent(provider, eventId) {
    const row = this.db.prepare(`
      SELECT rowid AS sequence, provider, event_id, status, received_at,
             processed_at, request_id, error_code,
             attempt_count, lease_token, lease_expires_at, last_attempt_at, payload_json
      FROM webhook_events WHERE provider = ? AND event_id = ?
    `).get(requiredString(provider, 'provider'), requiredString(eventId, 'eventId'));
    if (!row) return null;
    return Object.freeze({
      sequence: row.sequence,
      provider: row.provider,
      eventId: row.event_id,
      status: row.status,
      receivedAt: row.received_at,
      processedAt: row.processed_at,
      requestId: row.request_id,
      errorCode: row.error_code,
      attemptCount: row.attempt_count,
      leaseToken: row.lease_token,
      leaseExpiresAt: row.lease_expires_at,
      lastAttemptAt: row.last_attempt_at,
      payload: parseJson(row.payload_json),
    });
  }

  #claimWebhookInTransaction(provider, eventId, claimedAt, leaseDurationMs) {
    const current = this.getWebhookEvent(provider, eventId);
    if (!current) {
      throw new DomainError('WEBHOOK_NOT_FOUND', 'Webhook event was not found', { provider, eventId });
    }
    if (current.status === 'PROCESSED') {
      return { claimed: false, reason: 'PROCESSED', event: current };
    }
    if (
      current.status === 'PROCESSING' &&
      current.leaseExpiresAt !== null &&
      Date.parse(current.leaseExpiresAt) > Date.parse(claimedAt)
    ) {
      return { claimed: false, reason: 'LEASE_ACTIVE', event: current };
    }
    const eligible = current.status === 'RECEIVED' ||
      current.status === 'FAILED' ||
      current.status === 'PROCESSING';
    if (!eligible) {
      throw new DomainError('INVALID_WEBHOOK_STATE', 'Webhook event cannot be claimed', {
        provider,
        eventId,
        status: current.status,
      });
    }

    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(Date.parse(claimedAt) + leaseDurationMs).toISOString();
    const result = this.db.prepare(`
      UPDATE webhook_events
      SET status = 'PROCESSING',
          attempt_count = attempt_count + 1,
          lease_token = ?,
          lease_expires_at = ?,
          last_attempt_at = ?,
          processed_at = NULL,
          error_code = NULL
      WHERE provider = ? AND event_id = ?
        AND (
          status IN ('RECEIVED', 'FAILED')
          OR (status = 'PROCESSING' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
        )
    `).run(leaseToken, leaseExpiresAt, claimedAt, provider, eventId, claimedAt);
    if (result.changes !== 1) {
      throw new DomainError('CONCURRENT_MODIFICATION', 'Webhook event changed concurrently', {
        provider,
        eventId,
      });
    }

    const event = this.getWebhookEvent(provider, eventId);
    const eventType = current.status === 'FAILED'
      ? 'WEBHOOK_RETRY_CLAIMED'
      : current.status === 'PROCESSING'
        ? 'WEBHOOK_LEASE_RECLAIMED'
        : 'WEBHOOK_CLAIMED';
    this.#insertAudit({
      requestId: current.requestId,
      eventType,
      actorType: 'SYSTEM',
      occurredAt: claimedAt,
      details: {
        provider,
        eventId,
        attemptCount: event.attemptCount,
        leaseExpiresAt,
        priorStatus: current.status,
        priorLeaseExpiresAt: current.leaseExpiresAt,
      },
    });
    return {
      claimed: true,
      reason: null,
      event,
      priorStatus: current.status,
      priorErrorCode: current.errorCode,
    };
  }

  /**
   * Atomically acquires a fenced processing lease. FAILED events and abandoned
   * PROCESSING events become claimable again; PROCESSED and active leases do not.
   */
  claimWebhookEvent({ provider, eventId, claimedAt, leaseDurationMs } = {}) {
    const normalizedProvider = requiredString(provider, 'provider');
    const normalizedEventId = requiredString(eventId, 'eventId');
    const at = isoTime(claimedAt, 'claimedAt');
    const duration = leaseDuration(leaseDurationMs);
    return this.#transaction(() => this.#claimWebhookInTransaction(
      normalizedProvider,
      normalizedEventId,
      at,
      duration,
    ));
  }

  /** Claim the oldest recoverable event, useful for startup/background recovery. */
  claimNextWebhookEvent({ provider, claimedAt, leaseDurationMs, excludeEventIds = [] } = {}) {
    const normalizedProvider = provider === undefined ? null : requiredString(provider, 'provider');
    const at = isoTime(claimedAt, 'claimedAt');
    const duration = leaseDuration(leaseDurationMs);
    if (!Array.isArray(excludeEventIds) || excludeEventIds.length > 1000) {
      throw new DomainError('INVALID_REQUEST', 'excludeEventIds must be an array with at most 1000 entries');
    }
    const excluded = [...new Set(excludeEventIds.map((eventId) => requiredString(eventId, 'excludeEventIds')))].slice(0, 1000);
    const exclusionSql = excluded.length
      ? `AND event_id NOT IN (${excluded.map(() => '?').join(', ')})`
      : '';
    return this.#transaction(() => {
      const row = this.db.prepare(`
        SELECT provider, event_id
        FROM webhook_events
        WHERE (? IS NULL OR provider = ?)
          AND (
            status IN ('RECEIVED', 'FAILED')
            OR (status = 'PROCESSING' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
          )
          ${exclusionSql}
        ORDER BY
          CASE WHEN status = 'RECEIVED' THEN 0 ELSE 1 END ASC,
          attempt_count ASC,
          COALESCE(last_attempt_at, received_at) ASC,
          received_at ASC,
          provider ASC,
          event_id ASC
        LIMIT 1
      `).get(normalizedProvider, normalizedProvider, at, ...excluded);
      if (!row) return null;
      return this.#claimWebhookInTransaction(row.provider, row.event_id, at, duration);
    });
  }

  /** Extend an active lease without changing its fencing token or attempt. */
  renewWebhookLease({ provider, eventId, leaseToken, renewedAt, leaseDurationMs } = {}) {
    const normalizedProvider = requiredString(provider, 'provider');
    const normalizedEventId = requiredString(eventId, 'eventId');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const at = isoTime(renewedAt, 'renewedAt');
    const duration = leaseDuration(leaseDurationMs);
    const leaseExpiresAt = new Date(Date.parse(at) + duration).toISOString();
    return this.#transaction(() => {
      const current = this.getWebhookEvent(normalizedProvider, normalizedEventId);
      if (!current) {
        throw new DomainError('WEBHOOK_NOT_FOUND', 'Webhook event was not found', {
          provider: normalizedProvider,
          eventId: normalizedEventId,
        });
      }
      if (current.status !== 'PROCESSING') {
        throw new DomainError('WEBHOOK_NOT_PROCESSING', 'Webhook event is not being processed', {
          status: current.status,
        });
      }
      if (current.leaseToken !== normalizedLeaseToken) {
        throw new DomainError('WEBHOOK_LEASE_MISMATCH', 'Webhook processing lease belongs to another worker');
      }
      if (current.leaseExpiresAt === null || Date.parse(current.leaseExpiresAt) <= Date.parse(at)) {
        throw new DomainError('WEBHOOK_LEASE_EXPIRED', 'Webhook processing lease has expired');
      }
      const result = this.db.prepare(`
        UPDATE webhook_events
        SET lease_expires_at = ?
        WHERE provider = ? AND event_id = ? AND status = 'PROCESSING'
          AND lease_token = ? AND lease_expires_at > ?
      `).run(
        leaseExpiresAt,
        normalizedProvider,
        normalizedEventId,
        normalizedLeaseToken,
        at,
      );
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Webhook lease changed concurrently');
      }
      this.#insertAudit({
        requestId: current.requestId,
        eventType: 'WEBHOOK_LEASE_RENEWED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: {
          provider: normalizedProvider,
          eventId: normalizedEventId,
          attemptCount: current.attemptCount,
          leaseExpiresAt,
        },
      });
      return this.getWebhookEvent(normalizedProvider, normalizedEventId);
    });
  }

  /** A matching, unexpired PROCESSING lease is required to finish an attempt. */
  markWebhookEvent({
    provider,
    eventId,
    status,
    leaseToken,
    requestId = null,
    errorCode = null,
    processedAt,
  } = {}) {
    const normalizedStatus = requiredString(status, 'status');
    if (!WEBHOOK_STATUSES.has(normalizedStatus) || !['PROCESSED', 'FAILED'].includes(normalizedStatus)) {
      throw new DomainError('INVALID_REQUEST', 'status must be PROCESSED or FAILED');
    }
    const normalizedProvider = requiredString(provider, 'provider');
    const normalizedEventId = requiredString(eventId, 'eventId');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const at = isoTime(processedAt, 'processedAt');
    return this.#transaction(() => {
      const current = this.getWebhookEvent(normalizedProvider, normalizedEventId);
      if (!current) {
        throw new DomainError('WEBHOOK_NOT_FOUND', 'Webhook event was not found', {
          provider: normalizedProvider,
          eventId: normalizedEventId,
        });
      }
      if (current.status !== 'PROCESSING') {
        const code = current.status === 'PROCESSED' ? 'WEBHOOK_ALREADY_PROCESSED' : 'WEBHOOK_NOT_PROCESSING';
        throw new DomainError(code, 'Webhook event is not in PROCESSING state', {
          provider: normalizedProvider,
          eventId: normalizedEventId,
          status: current.status,
        });
      }
      if (current.leaseToken !== normalizedLeaseToken) {
        throw new DomainError('WEBHOOK_LEASE_MISMATCH', 'Webhook processing lease belongs to another worker');
      }
      if (current.leaseExpiresAt === null || Date.parse(current.leaseExpiresAt) <= Date.parse(at)) {
        throw new DomainError('WEBHOOK_LEASE_EXPIRED', 'Webhook processing lease has expired', {
          leaseExpiresAt: current.leaseExpiresAt,
          processedAt: at,
        });
      }
      const linkedRequestId = requestId ?? current.requestId;
      const result = this.db.prepare(`
        UPDATE webhook_events
        SET status = ?, processed_at = ?, request_id = ?, error_code = ?,
            lease_token = NULL, lease_expires_at = NULL
        WHERE provider = ? AND event_id = ? AND status = 'PROCESSING'
          AND lease_token = ? AND lease_expires_at > ?
      `).run(
        normalizedStatus,
        at,
        linkedRequestId,
        normalizedStatus === 'FAILED' ? errorCode : null,
        normalizedProvider,
        normalizedEventId,
        normalizedLeaseToken,
        at,
      );
      if (result.changes !== 1) throw new DomainError('CONCURRENT_MODIFICATION', 'Webhook changed concurrently');
      this.#insertAudit({
        requestId: linkedRequestId,
        eventType: normalizedStatus === 'PROCESSED' ? 'WEBHOOK_PROCESSED' : 'WEBHOOK_FAILED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: {
          provider: normalizedProvider,
          eventId: normalizedEventId,
          errorCode: normalizedStatus === 'FAILED' ? errorCode : null,
          attemptCount: current.attemptCount,
        },
      });
      return this.getWebhookEvent(normalizedProvider, normalizedEventId);
    });
  }

  #mapCampaignShortcut(row) {
    return Object.freeze({
      clientId: row.client_id,
      shortcutName: row.shortcut_name,
      revision: row.revision,
      campaignNameTemplate: row.campaign_name_template,
      dailyBudgetMinor: row.daily_budget_minor,
      targetRoiMilli: row.target_roi_milli,
      topUpThresholdBps: row.top_up_threshold_bps,
      createdAt: row.created_at,
      createdByLineUserId: row.created_by_line_user_id,
    });
  }

  saveCampaignShortcut({
    clientId,
    shortcutName,
    campaignNameTemplate,
    dailyBudgetMinor,
    targetRoiMilli,
    topUpThresholdBps,
    lineUserId,
    createdAt,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedName = requiredString(shortcutName, 'shortcutName');
    const normalizedTemplate = requiredString(campaignNameTemplate, 'campaignNameTemplate');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    const at = requiredIsoTime(createdAt, 'createdAt');
    const budget = safeMinor(dailyBudgetMinor, 'dailyBudgetMinor', { positive: true });
    const roi = safeMinor(targetRoiMilli, 'targetRoiMilli', { positive: true });
    const threshold = safeMinor(topUpThresholdBps, 'topUpThresholdBps', { positive: true });
    if (threshold >= 10_000) {
      throw new DomainError('INVALID_REQUEST', 'topUpThresholdBps must be below 10000');
    }
    return this.#transaction(() => {
      const current = this.db.prepare(`
        SELECT COALESCE(MAX(revision), 0) AS revision
        FROM campaign_shortcuts
        WHERE client_id = ? AND shortcut_name = ?
      `).get(normalizedClientId, normalizedName);
      const revision = Number(current.revision) + 1;
      this.db.prepare(`
        INSERT INTO campaign_shortcuts
          (client_id, shortcut_name, revision, campaign_name_template,
           daily_budget_minor, target_roi_milli, top_up_threshold_bps,
           created_at, created_by_line_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        normalizedClientId,
        normalizedName,
        revision,
        normalizedTemplate,
        budget,
        roi,
        threshold,
        at,
        normalizedUserId,
      );
      this.#insertAudit({
        eventType: 'CAMPAIGN_SHORTCUT_SAVED',
        actorType: 'LINE_USER',
        actorId: normalizedUserId,
        occurredAt: at,
        details: {
          clientId: normalizedClientId,
          shortcutName: normalizedName,
          revision,
          dailyBudgetMinor: budget,
          targetRoiMilli: roi,
          topUpThresholdBps: threshold,
        },
      });
      return this.getCampaignShortcut({ clientId: normalizedClientId, shortcutName: normalizedName });
    });
  }

  getCampaignShortcut({ clientId, shortcutName } = {}) {
    const row = this.db.prepare(`
      SELECT client_id, shortcut_name, revision, campaign_name_template,
             daily_budget_minor, target_roi_milli, top_up_threshold_bps,
             created_at, created_by_line_user_id
      FROM campaign_shortcuts
      WHERE client_id = ? AND shortcut_name = ?
      ORDER BY revision DESC
      LIMIT 1
    `).get(requiredString(clientId, 'clientId'), requiredString(shortcutName, 'shortcutName'));
    return row ? this.#mapCampaignShortcut(row) : null;
  }

  listCampaignShortcuts({ clientId } = {}) {
    return this.db.prepare(`
      SELECT c.client_id, c.shortcut_name, c.revision, c.campaign_name_template,
             c.daily_budget_minor, c.target_roi_milli, c.top_up_threshold_bps,
             c.created_at, c.created_by_line_user_id
      FROM campaign_shortcuts c
      WHERE c.client_id = ?
        AND c.revision = (
          SELECT MAX(latest.revision)
          FROM campaign_shortcuts latest
          WHERE latest.client_id = c.client_id
            AND latest.shortcut_name = c.shortcut_name
        )
      ORDER BY c.shortcut_name ASC
    `).all(requiredString(clientId, 'clientId')).map((row) => this.#mapCampaignShortcut(row));
  }

  #mapReportSubscription(row) {
    return Object.freeze({
      clientId: row.client_id,
      lineUserId: row.line_user_id,
      intervalMinutes: row.interval_minutes,
      enabled: row.enabled === 1,
      nextDueAt: row.next_due_at,
      lastOccurrenceAt: row.last_occurrence_at,
      updatedAt: row.updated_at,
    });
  }

  setReportSubscription({ clientId, lineUserId, intervalMinutes, enabled = true, now } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 60 || intervalMinutes > 1440) {
      throw new DomainError('INVALID_REQUEST', 'intervalMinutes must be between 60 and 1440');
    }
    const at = requiredIsoTime(now, 'now');
    const nextDueAt = new Date(Date.parse(at) + intervalMinutes * 60_000).toISOString();
    this.#transaction(() => {
      this.db.prepare(`
        INSERT INTO report_subscriptions
          (client_id, line_user_id, interval_minutes, enabled, next_due_at,
           last_occurrence_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(client_id, line_user_id) DO UPDATE SET
          interval_minutes = excluded.interval_minutes,
          enabled = excluded.enabled,
          next_due_at = excluded.next_due_at,
          updated_at = excluded.updated_at
      `).run(
        normalizedClientId,
        normalizedUserId,
        intervalMinutes,
        enabled ? 1 : 0,
        nextDueAt,
        at,
      );
      this.#insertAudit({
        eventType: enabled ? 'REPORT_SUBSCRIPTION_ENABLED' : 'REPORT_SUBSCRIPTION_DISABLED',
        actorType: 'LINE_USER',
        actorId: normalizedUserId,
        occurredAt: at,
        details: { clientId: normalizedClientId, intervalMinutes, nextDueAt },
      });
    });
    return this.getReportSubscription({ clientId: normalizedClientId, lineUserId: normalizedUserId });
  }

  getReportSubscription({ clientId, lineUserId } = {}) {
    const row = this.db.prepare(`
      SELECT client_id, line_user_id, interval_minutes, enabled, next_due_at,
             last_occurrence_at, updated_at
      FROM report_subscriptions
      WHERE client_id = ? AND line_user_id = ?
    `).get(requiredString(clientId, 'clientId'), requiredString(lineUserId, 'lineUserId'));
    return row ? this.#mapReportSubscription(row) : null;
  }

  disableReportSubscription({ clientId, lineUserId, now } = {}) {
    const existing = this.getReportSubscription({ clientId, lineUserId });
    if (!existing) return null;
    return this.setReportSubscription({
      clientId,
      lineUserId,
      intervalMinutes: existing.intervalMinutes,
      enabled: false,
      now,
    });
  }

  claimDueReportSubscriptions({ now, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be between 1 and 1000');
    }
    const at = requiredIsoTime(now, 'now');
    return this.db.prepare(`
      SELECT client_id, line_user_id, interval_minutes, enabled, next_due_at,
             last_occurrence_at, updated_at
      FROM report_subscriptions
      WHERE enabled = 1 AND next_due_at <= ?
      ORDER BY next_due_at ASC, client_id ASC, line_user_id ASC
      LIMIT ?
    `).all(at, limit).map((row) => Object.freeze({
      ...this.#mapReportSubscription(row),
      occurrenceAt: row.next_due_at,
    }));
  }

  completeReportOccurrence({ clientId, lineUserId, occurrenceAt, now } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    const occurrence = requiredIsoTime(occurrenceAt, 'occurrenceAt');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const current = this.getReportSubscription({
        clientId: normalizedClientId,
        lineUserId: normalizedUserId,
      });
      if (!current || !current.enabled || current.nextDueAt !== occurrence) return current;
      let nextDueMilliseconds = Date.parse(occurrence) + current.intervalMinutes * 60_000;
      while (nextDueMilliseconds <= Date.parse(at)) {
        nextDueMilliseconds += current.intervalMinutes * 60_000;
      }
      const nextDueAt = new Date(nextDueMilliseconds).toISOString();
      const result = this.db.prepare(`
        UPDATE report_subscriptions
        SET next_due_at = ?, last_occurrence_at = ?, updated_at = ?
        WHERE client_id = ? AND line_user_id = ? AND next_due_at = ? AND enabled = 1
      `).run(
        nextDueAt,
        occurrence,
        at,
        normalizedClientId,
        normalizedUserId,
        occurrence,
      );
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Report occurrence changed concurrently');
      }
      return this.getReportSubscription({
        clientId: normalizedClientId,
        lineUserId: normalizedUserId,
      });
    });
  }

  #mapControlRequest(row) {
    return Object.freeze({
      id: row.id,
      clientId: row.client_id,
      action: row.action,
      state: row.state,
      version: row.version,
      requestedByLineUserId: row.requested_by_line_user_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      updatedAt: row.updated_at,
      data: Object.freeze(parseJson(row.data_json)),
    });
  }

  createCampaignControlRequest({
    id,
    clientId,
    action,
    requestedByLineUserId,
    createdAt,
    expiresAt,
    data,
  } = {}) {
    const normalizedId = requiredString(id, 'id');
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedAction = requiredString(action, 'action');
    const normalizedUserId = requiredString(requestedByLineUserId, 'requestedByLineUserId');
    const created = requiredIsoTime(createdAt, 'createdAt');
    const expires = requiredIsoTime(expiresAt, 'expiresAt');
    if (Date.parse(expires) <= Date.parse(created)) {
      throw new DomainError('INVALID_REQUEST', 'expiresAt must be later than createdAt');
    }
    this.#transaction(() => {
      this.db.prepare(`
        INSERT INTO campaign_control_requests
          (id, client_id, action, state, version, requested_by_line_user_id,
           created_at, expires_at, updated_at, data_json)
        VALUES (?, ?, ?, 'PENDING_CONFIRMATION', 1, ?, ?, ?, ?, ?)
      `).run(
        normalizedId,
        normalizedClientId,
        normalizedAction,
        normalizedUserId,
        created,
        expires,
        created,
        json(data, 'data'),
      );
      this.#insertAudit({
        eventType: 'CAMPAIGN_CONTROL_REQUEST_CREATED',
        actorType: 'LINE_USER',
        actorId: normalizedUserId,
        occurredAt: created,
        details: { controlRequestId: normalizedId, clientId: normalizedClientId, action: normalizedAction },
      });
    });
    return this.getCampaignControlRequest(normalizedId);
  }

  getCampaignControlRequest(id) {
    const row = this.db.prepare(`
      SELECT id, client_id, action, state, version, requested_by_line_user_id,
             created_at, expires_at, updated_at, data_json
      FROM campaign_control_requests WHERE id = ?
    `).get(requiredString(id, 'id'));
    return row ? this.#mapControlRequest(row) : null;
  }

  #couponResolutionMatchesReplay(controlRequestId, version, outcome) {
    const rows = this.db.prepare(`
      SELECT details_json
      FROM audit_events
      WHERE event_type = 'CAMPAIGN_CONTROL_REQUEST_EXPIRED'
      ORDER BY sequence DESC
    `).all();
    for (const row of rows) {
      const details = parseJson(row.details_json);
      if (details?.controlRequestId !== controlRequestId) continue;
      return details.fromVersion === version && details.outcome === outcome;
    }
    return false;
  }

  transitionCampaignControlRequest({ id, version, lineUserId, outcome, now } = {}) {
    const normalizedId = requiredString(id, 'id');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new DomainError('INVALID_REQUEST', 'version must be a positive integer');
    }
    const at = requiredIsoTime(now, 'now');
    const targetState = outcome === 'confirm'
      ? 'CONFIRMED_DRY_RUN'
      : outcome === 'confirm_live'
        ? 'CONFIRMED'
        : outcome === 'reject'
          ? 'CANCELLED'
          : null;
    if (!targetState) throw new DomainError('INVALID_REQUEST', 'outcome is invalid');
    return this.#transaction(() => {
      const current = this.getCampaignControlRequest(normalizedId);
      if (!current) throw new DomainError('REQUEST_NOT_FOUND', 'Campaign control request was not found');
      if (current.state !== 'PENDING_CONFIRMATION') {
        throw new DomainError('INVALID_STATE', `Campaign control request is ${current.state}`);
      }
      if (current.version !== version) throw new DomainError('CONCURRENT_MODIFICATION', 'Request version changed');
      const expired = Date.parse(at) >= Date.parse(current.expiresAt);
      const nextState = expired ? 'EXPIRED' : targetState;
      const result = this.db.prepare(`
        UPDATE campaign_control_requests
        SET state = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND state = 'PENDING_CONFIRMATION' AND version = ?
      `).run(nextState, at, normalizedId, version);
      if (result.changes !== 1) throw new DomainError('CONCURRENT_MODIFICATION', 'Request changed concurrently');
      this.#insertAudit({
        eventType: expired ? 'CAMPAIGN_CONTROL_REQUEST_EXPIRED' : `CAMPAIGN_CONTROL_REQUEST_${nextState}`,
        actorType: 'LINE_USER',
        actorId: normalizedUserId,
        occurredAt: at,
        details: { controlRequestId: normalizedId, clientId: current.clientId, action: current.action },
      });
      return this.getCampaignControlRequest(normalizedId);
    });
  }

  #mapCouponSchedule(row) {
    return Object.freeze({
      id: row.id,
      controlRequestId: row.control_request_id,
      clientId: row.client_id,
      lineUserId: row.line_user_id,
      eventAt: row.event_at,
      notifyAt: row.notify_at,
      budgetMinor: row.budget_minor,
      status: row.status,
      attemptCount: row.attempt_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastError: row.last_error,
    });
  }

  #insertCouponSchedule({ controlRequestId, clientId, lineUserId, eventAt, notifyAt, budgetMinor, now }) {
    const normalizedControlRequestId = controlRequestId === null
      ? null
      : requiredString(controlRequestId, 'controlRequestId');
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    const event = requiredIsoTime(eventAt, 'eventAt');
    const notify = requiredIsoTime(notifyAt, 'notifyAt');
    const at = requiredIsoTime(now, 'now');
    const budget = safeMinor(budgetMinor, 'budgetMinor', { positive: true });

    if (normalizedControlRequestId !== null) {
      const controlRequest = this.getCampaignControlRequest(normalizedControlRequestId);
      if (!controlRequest) {
        throw new DomainError(
          'REQUEST_NOT_FOUND',
          'Coupon control request was not found',
          { controlRequestId: normalizedControlRequestId },
        );
      }
      if (controlRequest.action !== 'SCHEDULE_COUPON_BOOST') {
        throw new DomainError(
          'INVALID_REQUEST',
          'Campaign control request is not a coupon boost schedule',
          { controlRequestId: normalizedControlRequestId, action: controlRequest.action },
        );
      }
      const desired = controlRequest.data?.desired;
      const matchesControl = controlRequest.clientId === normalizedClientId
        && controlRequest.requestedByLineUserId === normalizedUserId
        && requiredIsoTime(desired?.eventAt, 'controlRequest.data.desired.eventAt') === event
        && requiredIsoTime(desired?.notifyAt, 'controlRequest.data.desired.notifyAt') === notify
        && desired?.dailyBudgetMinor === budget;
      if (!matchesControl) {
        throw new DomainError(
          'COUPON_SCHEDULE_CONFLICT',
          'Coupon schedule does not match its control request',
          { controlRequestId: normalizedControlRequestId },
        );
      }
      const existing = this.getCouponScheduleByControlRequestId(normalizedControlRequestId);
      if (existing) {
        const identical = existing.clientId === normalizedClientId
          && existing.lineUserId === normalizedUserId
          && existing.eventAt === event
          && existing.notifyAt === notify
          && existing.budgetMinor === budget;
        if (!identical) {
          throw new DomainError(
            'COUPON_SCHEDULE_CONFLICT',
            'Coupon control request is already linked to a different schedule',
            { controlRequestId: normalizedControlRequestId, scheduleId: existing.id },
          );
        }
        return existing;
      }
    }

    if (Date.parse(notify) >= Date.parse(event) || Date.parse(notify) <= Date.parse(at)) {
      throw new DomainError('INVALID_REQUEST', 'Coupon notifyAt must be in the future and before eventAt');
    }

    // A linked schedule derives its primary key from the immutable control id.
    // Together with the unique FK this gives retries one stable one-to-one map.
    const id = normalizedControlRequestId === null
      ? `cs_${randomUUID()}`
      : `cs_${normalizedControlRequestId}`;
    this.db.prepare(`
      INSERT INTO coupon_schedules
        (id, control_request_id, client_id, line_user_id, event_at, notify_at,
         budget_minor, status, attempt_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)
    `).run(
      id,
      normalizedControlRequestId,
      normalizedClientId,
      normalizedUserId,
      event,
      notify,
      budget,
      at,
      at,
    );
    this.#insertAudit({
      eventType: 'COUPON_SCHEDULE_CREATED',
      actorType: 'LINE_USER',
      actorId: normalizedUserId,
      occurredAt: at,
      details: {
        scheduleId: id,
        controlRequestId: normalizedControlRequestId,
        clientId: normalizedClientId,
        eventAt: event,
        notifyAt: notify,
        budgetMinor: budget,
      },
    });
    return this.getCouponSchedule(id);
  }

  createCouponSchedule({
    controlRequestId = null,
    clientId,
    lineUserId,
    eventAt,
    notifyAt,
    budgetMinor,
    now,
  } = {}) {
    return this.#transaction(() => this.#insertCouponSchedule({
      controlRequestId,
      clientId,
      lineUserId,
      eventAt,
      notifyAt,
      budgetMinor,
      now,
    }));
  }

  getCouponSchedule(id) {
    const row = this.db.prepare(`
      SELECT id, control_request_id, client_id, line_user_id, event_at, notify_at,
             budget_minor, status, attempt_count, created_at, updated_at, last_error
      FROM coupon_schedules WHERE id = ?
    `).get(requiredString(id, 'id'));
    return row ? this.#mapCouponSchedule(row) : null;
  }

  getCouponScheduleByControlRequestId(controlRequestId) {
    const row = this.db.prepare(`
      SELECT id, control_request_id, client_id, line_user_id, event_at, notify_at,
             budget_minor, status, attempt_count, created_at, updated_at, last_error
      FROM coupon_schedules WHERE control_request_id = ?
    `).get(requiredString(controlRequestId, 'controlRequestId'));
    return row ? this.#mapCouponSchedule(row) : null;
  }

  /**
   * Resolves a coupon confirmation and creates its durable reminder as one
   * transaction. A retry carrying the original version/outcome returns the
   * already-resolved request and its one linked schedule without another write.
   */
  transitionCouponBoostControlRequest({ id, version, lineUserId, outcome, now } = {}) {
    const normalizedId = requiredString(id, 'id');
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new DomainError('INVALID_REQUEST', 'version must be a positive integer');
    }
    const at = requiredIsoTime(now, 'now');
    const targetState = outcome === 'confirm'
      ? 'CONFIRMED_DRY_RUN'
      : outcome === 'confirm_live'
        ? 'CONFIRMED'
        : outcome === 'reject'
          ? 'CANCELLED'
          : outcome === 'expire'
            ? 'EXPIRED'
            : null;
    if (!targetState) throw new DomainError('INVALID_REQUEST', 'outcome is invalid');
    const normalizedUserId = outcome === 'expire'
      ? null
      : requiredString(lineUserId, 'lineUserId');

    return this.#transaction(() => {
      let current = this.getCampaignControlRequest(normalizedId);
      if (!current) throw new DomainError('REQUEST_NOT_FOUND', 'Campaign control request was not found');
      if (current.action !== 'SCHEDULE_COUPON_BOOST') {
        throw new DomainError(
          'INVALID_REQUEST',
          'Campaign control request is not a coupon boost schedule',
          { controlRequestId: normalizedId, action: current.action },
        );
      }

      // Idempotent postback/webhook replay. EXPIRED is also terminal when a
      // confirm/reject first arrived after its deadline.
      const replayedTerminalState = current.version === version + 1
        && (current.state === 'EXPIRED'
          ? this.#couponResolutionMatchesReplay(normalizedId, version, outcome)
          : current.state === targetState);
      if (replayedTerminalState) {
        let schedule = this.getCouponScheduleByControlRequestId(normalizedId);
        if (
          schedule === null
          && (current.state === 'CONFIRMED_DRY_RUN' || current.state === 'CONFIRMED')
        ) {
          const desired = current.data?.desired;
          schedule = this.#insertCouponSchedule({
            controlRequestId: current.id,
            clientId: current.clientId,
            lineUserId: current.requestedByLineUserId,
            eventAt: desired?.eventAt,
            notifyAt: desired?.notifyAt,
            budgetMinor: desired?.dailyBudgetMinor,
            now: current.updatedAt,
          });
        }
        return Object.freeze({ request: current, schedule });
      }

      if (current.state !== 'PENDING_CONFIRMATION') {
        throw new DomainError('INVALID_STATE', `Campaign control request is ${current.state}`);
      }
      if (current.version !== version) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Request version changed');
      }
      if (outcome === 'expire' && Date.parse(at) < Date.parse(current.expiresAt)) {
        throw new DomainError('INVALID_STATE', 'Campaign control request has not expired');
      }

      const expired = Date.parse(at) >= Date.parse(current.expiresAt);
      const nextState = expired ? 'EXPIRED' : targetState;
      const result = this.db.prepare(`
        UPDATE campaign_control_requests
        SET state = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND state = 'PENDING_CONFIRMATION' AND version = ?
      `).run(nextState, at, normalizedId, version);
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Request changed concurrently');
      }
      this.#insertAudit({
        eventType: expired || outcome === 'expire'
          ? 'CAMPAIGN_CONTROL_REQUEST_EXPIRED'
          : `CAMPAIGN_CONTROL_REQUEST_${nextState}`,
        actorType: outcome === 'expire' ? 'SYSTEM' : 'LINE_USER',
        actorId: outcome === 'expire' ? null : normalizedUserId,
        occurredAt: at,
        details: {
          controlRequestId: normalizedId,
          clientId: current.clientId,
          action: current.action,
          outcome,
          fromVersion: version,
        },
      });

      current = this.getCampaignControlRequest(normalizedId);
      let schedule = null;
      if (current.state === 'CONFIRMED_DRY_RUN' || current.state === 'CONFIRMED') {
        const desired = current.data?.desired;
        schedule = this.#insertCouponSchedule({
          controlRequestId: current.id,
          clientId: current.clientId,
          lineUserId: current.requestedByLineUserId,
          eventAt: desired?.eventAt,
          notifyAt: desired?.notifyAt,
          budgetMinor: desired?.dailyBudgetMinor,
          now: at,
        });
      }
      return Object.freeze({ request: current, schedule });
    });
  }

  cancelPendingCouponSchedules({ clientId, lineUserId, now } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const pending = this.db.prepare(`
        SELECT id, control_request_id
        FROM coupon_schedules
        WHERE client_id = ? AND line_user_id = ? AND status = 'PENDING'
        ORDER BY id ASC
      `).all(normalizedClientId, normalizedUserId);
      const result = this.db.prepare(`
        UPDATE coupon_schedules
        SET status = 'CANCELLED', updated_at = ?
        WHERE client_id = ? AND line_user_id = ? AND status = 'PENDING'
      `).run(at, normalizedClientId, normalizedUserId);
      if (Number(result.changes) !== pending.length) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Coupon schedules changed concurrently');
      }
      for (const schedule of pending) {
        this.#insertAudit({
          eventType: 'COUPON_SCHEDULE_CANCELLED',
          actorType: 'LINE_USER',
          actorId: normalizedUserId,
          occurredAt: at,
          details: {
            scheduleId: schedule.id,
            controlRequestId: schedule.control_request_id,
            clientId: normalizedClientId,
          },
        });
      }
      return pending.length;
    });
  }

  claimDueCouponSchedules({ now, limit = 20 } = {}) {
    const at = requiredIsoTime(now, 'now');
    const staleProcessingBefore = new Date(Date.parse(at) - 120_000).toISOString();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError('INVALID_REQUEST', 'limit must be between 1 and 100');
    }
    return this.#transaction(() => {
      const rows = this.db.prepare(`
        SELECT id, control_request_id, client_id, line_user_id, event_at,
               notify_at, budget_minor, status, attempt_count, created_at,
               updated_at, last_error
        FROM coupon_schedules
        WHERE notify_at <= ?
          AND (
            status = 'PENDING'
            OR (status = 'PROCESSING' AND updated_at <= ?)
          )
        ORDER BY notify_at ASC, id ASC
        LIMIT ?
      `).all(at, staleProcessingBefore, limit);
      const claimed = [];
      for (const row of rows) {
        const result = this.db.prepare(`
          UPDATE coupon_schedules
          SET status = 'PROCESSING', attempt_count = attempt_count + 1, updated_at = ?
          WHERE id = ?
            AND (
              status = 'PENDING'
              OR (status = 'PROCESSING' AND updated_at <= ?)
            )
        `).run(at, row.id, staleProcessingBefore);
        if (result.changes === 1) {
          const schedule = this.getCouponSchedule(row.id);
          this.#insertAudit({
            eventType: 'COUPON_SCHEDULE_CLAIMED',
            actorType: 'SYSTEM',
            occurredAt: at,
            details: {
              scheduleId: schedule.id,
              controlRequestId: schedule.controlRequestId,
              clientId: schedule.clientId,
              attemptCount: schedule.attemptCount,
              reclaimed: row.status === 'PROCESSING',
            },
          });
          claimed.push(schedule);
        }
      }
      return claimed;
    });
  }

  finishCouponSchedule({ id, ok, now, error = null } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const current = this.getCouponSchedule(id);
      if (!current || current.status !== 'PROCESSING') return current;
      const retry = !ok && current.attemptCount < 3;
      const status = ok ? 'SENT' : retry ? 'PENDING' : 'FAILED';
      const notifyAt = retry ? new Date(Date.parse(at) + 60_000).toISOString() : current.notifyAt;
      const normalizedError = error == null ? null : String(error).slice(0, 500);
      const result = this.db.prepare(`
        UPDATE coupon_schedules
        SET status = ?, notify_at = ?, updated_at = ?, last_error = ?
        WHERE id = ? AND status = 'PROCESSING'
      `).run(status, notifyAt, at, normalizedError, current.id);
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Coupon schedule changed concurrently');
      }
      this.#insertAudit({
        eventType: 'COUPON_SCHEDULE_FINISHED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: {
          scheduleId: current.id,
          controlRequestId: current.controlRequestId,
          clientId: current.clientId,
          status,
          retry,
          attemptCount: current.attemptCount,
          error: normalizedError,
        },
      });
      return this.getCouponSchedule(current.id);
    });
  }

  #mapAutoBoostProfile(row) {
    const originalWindows = parseJson(row.original_windows_json);
    const mergedWindows = parseJson(row.merged_windows_json);
    return Object.freeze({
      clientId: row.client_id,
      revision: row.revision,
      activationGeneration: row.activation_generation,
      enabled: row.enabled === 1,
      executionMode: row.execution_mode,
      lastCommandSequence: row.last_command_sequence,
      lastCommandTimestampMs: row.last_command_timestamp_ms,
      baseBudgetMinor: row.base_budget_minor,
      targetBudgetMinor: row.target_budget_minor,
      policyCapMinor: row.policy_cap_minor,
      boostBps: row.boost_bps,
      leadMinutes: row.lead_minutes,
      originalWindows: Object.freeze(originalWindows),
      mergedWindows: Object.freeze(mergedWindows),
      sourceEventId: row.source_event_id,
      lastToggleSourceEventId: row.last_toggle_source_event_id,
      ownerLineUserId: row.owner_line_user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  #autoBoostProfileSelect() {
    return `
      SELECT client_id, revision, activation_generation, enabled, execution_mode,
             last_command_sequence, last_command_timestamp_ms,
             base_budget_minor, target_budget_minor,
             policy_cap_minor, boost_bps,
             lead_minutes, original_windows_json, merged_windows_json,
             source_event_id, last_toggle_source_event_id, owner_line_user_id,
             created_at, updated_at
      FROM auto_boost_profiles
    `;
  }

  #findAutoBoostSourceEvent(sourceEventId) {
    const rows = this.db.prepare(`
      SELECT event_type, details_json
      FROM audit_events
      WHERE event_type LIKE 'AUTO_BOOST_%'
      ORDER BY sequence DESC
    `).all();
    for (const row of rows) {
      const details = parseJson(row.details_json);
      if (details?.sourceEventId === sourceEventId) {
        return Object.freeze({ eventType: row.event_type, details });
      }
    }
    return null;
  }

  #hasActiveAutoBoostRestoreDrain(clientId) {
    return Boolean(this.db.prepare(`
      SELECT 1
      FROM auto_boost_occurrences restore
      JOIN auto_boost_occurrences matching_boost
        ON matching_boost.client_id = restore.client_id
       AND matching_boost.revision = restore.revision
       AND matching_boost.activation_generation = restore.activation_generation
       AND matching_boost.local_date = restore.local_date
       AND matching_boost.block_index = restore.block_index
       AND matching_boost.phase = 'BOOST'
      WHERE restore.client_id = ?
        AND restore.phase = 'RESTORE'
        AND restore.status IN ('PENDING', 'PROCESSING')
        AND matching_boost.status IN (
          'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
        )
      LIMIT 1
    `).get(requiredString(clientId, 'clientId')));
  }

  getAutoBoostProfile({ clientId } = {}) {
    const row = this.db.prepare(`
      ${this.#autoBoostProfileSelect()}
      WHERE client_id = ?
    `).get(requiredString(clientId, 'clientId'));
    return row ? this.#mapAutoBoostProfile(row) : null;
  }

  /**
   * Stores the single current recurring Auto Boost profile for a client.
   * Profiles are editable only while OFF. The provider event id makes webhook
   * delivery replay-safe and a genuine edit advances the immutable revision.
   */
  saveAutoBoostProfile({
    clientId,
    baseBudgetMinor,
    targetBudgetMinor,
    policyCapMinor,
    boostBps,
    leadMinutes,
    originalWindows,
    mergedWindows,
    sourceEventId,
    ownerLineUserId,
    lineUserId,
    executionMode = 'DRY_RUN',
    commandSequence,
    commandTimestampMs = null,
    now,
    createdAt,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const baseBudget = safeMinor(baseBudgetMinor, 'baseBudgetMinor', { positive: true });
    const targetBudget = safeMinor(targetBudgetMinor, 'targetBudgetMinor', { positive: true });
    const policyCap = safeMinor(policyCapMinor, 'policyCapMinor', { positive: true });
    const normalizedBoostBps = positiveInteger(boostBps, 'boostBps', 10_000);
    const normalizedLeadMinutes = positiveInteger(leadMinutes, 'leadMinutes', 1_440);
    const normalizedOriginalWindows = jsonArray(originalWindows, 'originalWindows');
    const normalizedMergedWindows = jsonArray(mergedWindows, 'mergedWindows');
    const normalizedSourceEventId = requiredString(sourceEventId, 'sourceEventId');
    const normalizedOwner = requiredString(
      ownerLineUserId ?? lineUserId,
      'ownerLineUserId',
    );
    const normalizedMode = requiredString(executionMode, 'executionMode');
    const normalizedCommandSequence = positiveInteger(commandSequence, 'commandSequence');
    const normalizedCommandTimestamp = optionalEpochMilliseconds(
      commandTimestampMs,
      'commandTimestampMs',
    );
    const at = requiredIsoTime(now ?? createdAt, 'now');
    if (normalizedMode !== 'DRY_RUN') {
      throw new DomainError(
        'INVALID_REQUEST',
        'Auto Boost executionMode must be DRY_RUN until TikTok write access is approved',
        { field: 'executionMode', value: normalizedMode },
      );
    }
    if (targetBudget < baseBudget) {
      throw new DomainError(
        'INVALID_REQUEST',
        'targetBudgetMinor must be greater than or equal to baseBudgetMinor',
        { field: 'targetBudgetMinor' },
      );
    }
    if (targetBudget > policyCap) {
      throw new DomainError(
        'POLICY_CAP_EXCEEDED',
        'targetBudgetMinor must not exceed policyCapMinor',
        { targetBudgetMinor: targetBudget, policyCapMinor: policyCap },
      );
    }

    return this.#transaction(() => {
      const existing = this.getAutoBoostProfile({ clientId: normalizedClientId });
      if (existing?.sourceEventId === normalizedSourceEventId) return existing;

      const priorEvent = this.#findAutoBoostSourceEvent(normalizedSourceEventId);
      if (priorEvent) {
        if (
          (
            priorEvent.eventType === 'AUTO_BOOST_PROFILE_SAVED'
            || (
              priorEvent.eventType === 'AUTO_BOOST_STALE_COMMAND_IGNORED'
              && priorEvent.details.operation === 'SAVE'
            )
          )
          && priorEvent.details.clientId === normalizedClientId
        ) {
          return existing;
        }
        throw new DomainError(
          'AUTO_BOOST_SOURCE_EVENT_CONFLICT',
          'Auto Boost source event was already used by another operation',
          { sourceEventId: normalizedSourceEventId },
        );
      }

      const commandOrder = existing
        ? compareAutoBoostCommandOrder(
            normalizedCommandTimestamp,
            normalizedCommandSequence,
            existing,
          )
        : 1;
      if (existing && commandOrder < 0) {
        this.#insertAudit({
          eventType: 'AUTO_BOOST_STALE_COMMAND_IGNORED',
          actorType: 'LINE_USER',
          actorId: normalizedOwner,
          occurredAt: at,
          details: {
            clientId: normalizedClientId,
            operation: 'SAVE',
            sourceEventId: normalizedSourceEventId,
            commandSequence: normalizedCommandSequence,
            commandTimestampMs: normalizedCommandTimestamp,
            lastCommandSequence: existing.lastCommandSequence,
            lastCommandTimestampMs: existing.lastCommandTimestampMs,
          },
        });
        return existing;
      }
      if (existing && commandOrder === 0) {
        throw new DomainError(
          'AUTO_BOOST_COMMAND_ORDER_CONFLICT',
          'Auto Boost command sequence was reused by another event',
          { commandSequence: normalizedCommandSequence },
        );
      }

      const eventOwner = this.db.prepare(`
        SELECT client_id
        FROM auto_boost_profiles
        WHERE source_event_id = ?
      `).get(normalizedSourceEventId);
      if (eventOwner) {
        throw new DomainError(
          'AUTO_BOOST_SOURCE_EVENT_CONFLICT',
          'Auto Boost source event was already used for another profile',
          { sourceEventId: normalizedSourceEventId },
        );
      }
      if (existing?.enabled) {
        throw new DomainError(
          'AUTO_BOOST_PROFILE_ENABLED',
          'Turn Auto Boost OFF before editing its profile',
          { clientId: normalizedClientId, revision: existing.revision },
        );
      }
      if (existing && this.#hasActiveAutoBoostRestoreDrain(normalizedClientId)) {
        throw new DomainError(
          'AUTO_BOOST_RESTORE_PENDING',
          'รอบ Auto Boost ที่เริ่มแล้วกำลังรอคืนงบ กรุณารอให้คืนงบเสร็จก่อนแก้ตาราง',
          { clientId: normalizedClientId, revision: existing.revision },
        );
      }

      const revision = (existing?.revision ?? 0) + 1;
      const activationGeneration = existing?.activationGeneration ?? 0;
      const firstCreatedAt = existing?.createdAt ?? at;
      const cancelled = this.db.prepare(`
        UPDATE auto_boost_occurrences
        SET status = 'CANCELLED', lease_token = NULL, lease_expires_at = NULL,
            updated_at = ?, completed_at = ?
        WHERE client_id = ? AND status = 'PENDING'
      `).run(at, at, normalizedClientId);

      this.db.prepare(`
        INSERT INTO auto_boost_profiles (
          client_id, revision, activation_generation, enabled, execution_mode,
          last_command_sequence, last_command_timestamp_ms,
          base_budget_minor, target_budget_minor,
          policy_cap_minor, boost_bps,
          lead_minutes, original_windows_json, merged_windows_json,
          source_event_id, last_toggle_source_event_id, last_toggle_enabled,
          owner_line_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          revision = excluded.revision,
          activation_generation = excluded.activation_generation,
          enabled = 0,
          execution_mode = excluded.execution_mode,
          last_command_sequence = excluded.last_command_sequence,
          last_command_timestamp_ms = excluded.last_command_timestamp_ms,
          base_budget_minor = excluded.base_budget_minor,
          target_budget_minor = excluded.target_budget_minor,
          policy_cap_minor = excluded.policy_cap_minor,
          boost_bps = excluded.boost_bps,
          lead_minutes = excluded.lead_minutes,
          original_windows_json = excluded.original_windows_json,
          merged_windows_json = excluded.merged_windows_json,
          source_event_id = excluded.source_event_id,
          last_toggle_source_event_id = NULL,
          last_toggle_enabled = NULL,
          owner_line_user_id = excluded.owner_line_user_id,
          updated_at = excluded.updated_at
      `).run(
        normalizedClientId,
        revision,
        activationGeneration,
        normalizedMode,
        normalizedCommandSequence,
        normalizedCommandTimestamp,
        baseBudget,
        targetBudget,
        policyCap,
        normalizedBoostBps,
        normalizedLeadMinutes,
        json(normalizedOriginalWindows, 'originalWindows'),
        json(normalizedMergedWindows, 'mergedWindows'),
        normalizedSourceEventId,
        normalizedOwner,
        firstCreatedAt,
        at,
      );
      this.#insertAudit({
        eventType: 'AUTO_BOOST_PROFILE_SAVED',
        actorType: 'LINE_USER',
        actorId: normalizedOwner,
        occurredAt: at,
        details: {
          clientId: normalizedClientId,
          revision,
          activationGeneration,
          executionMode: normalizedMode,
          baseBudgetMinor: baseBudget,
          targetBudgetMinor: targetBudget,
          policyCapMinor: policyCap,
          boostBps: normalizedBoostBps,
          leadMinutes: normalizedLeadMinutes,
          cancelledOccurrenceCount: Number(cancelled.changes),
          sourceEventId: normalizedSourceEventId,
          commandSequence: normalizedCommandSequence,
          commandTimestampMs: normalizedCommandTimestamp,
        },
      });
      return this.getAutoBoostProfile({ clientId: normalizedClientId });
    });
  }

  /** Compare-and-set toggle. OFF -> ON creates a fresh execution generation. */
  setAutoBoostEnabled({
    clientId,
    enabled,
    expectedRevision,
    lineUserId,
    sourceEventId = null,
    commandSequence,
    commandTimestampMs = null,
    now,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    if (typeof enabled !== 'boolean') {
      throw new DomainError('INVALID_REQUEST', 'enabled must be a boolean', { field: 'enabled' });
    }
    if (expectedRevision !== undefined) {
      positiveInteger(expectedRevision, 'expectedRevision');
    }
    const normalizedUserId = requiredString(lineUserId, 'lineUserId');
    const normalizedSourceEventId = sourceEventId === null || sourceEventId === undefined
      ? null
      : requiredString(sourceEventId, 'sourceEventId');
    const normalizedCommandSequence = positiveInteger(commandSequence, 'commandSequence');
    const normalizedCommandTimestamp = optionalEpochMilliseconds(
      commandTimestampMs,
      'commandTimestampMs',
    );
    const at = requiredIsoTime(now, 'now');

    return this.#transaction(() => {
      const current = this.getAutoBoostProfile({ clientId: normalizedClientId });
      if (!current) {
        throw new DomainError('AUTO_BOOST_PROFILE_NOT_FOUND', 'Auto Boost profile was not found', {
          clientId: normalizedClientId,
        });
      }
      if (current.lastToggleSourceEventId === normalizedSourceEventId && normalizedSourceEventId) {
        const last = this.db.prepare(`
          SELECT last_toggle_enabled
          FROM auto_boost_profiles
          WHERE client_id = ?
        `).get(normalizedClientId);
        if ((last.last_toggle_enabled === 1) !== enabled) {
          throw new DomainError(
            'AUTO_BOOST_SOURCE_EVENT_CONFLICT',
            'Auto Boost toggle event was replayed with a different desired state',
            { sourceEventId: normalizedSourceEventId },
          );
        }
        return current;
      }
      if (normalizedSourceEventId) {
        const priorEvent = this.#findAutoBoostSourceEvent(normalizedSourceEventId);
        if (priorEvent) {
          const priorEnabled = priorEvent.eventType === 'AUTO_BOOST_PROFILE_ENABLED'
            ? true
            : priorEvent.eventType === 'AUTO_BOOST_PROFILE_DISABLED'
              ? false
              : priorEvent.eventType === 'AUTO_BOOST_PROFILE_TOGGLE_NOOP'
                ? priorEvent.details.enabled
                : priorEvent.eventType === 'AUTO_BOOST_STALE_COMMAND_IGNORED'
                  ? priorEvent.details.operation === 'ENABLE'
                    ? true
                    : priorEvent.details.operation === 'DISABLE'
                      ? false
                      : null
                : null;
          if (priorEvent.details.clientId !== normalizedClientId || priorEnabled !== enabled) {
            throw new DomainError(
              'AUTO_BOOST_SOURCE_EVENT_CONFLICT',
              'Auto Boost source event was already used by another operation',
              { sourceEventId: normalizedSourceEventId },
            );
          }
          return current;
        }
      }
      const commandOrder = compareAutoBoostCommandOrder(
        normalizedCommandTimestamp,
        normalizedCommandSequence,
        current,
      );
      if (commandOrder < 0) {
        this.#insertAudit({
          eventType: 'AUTO_BOOST_STALE_COMMAND_IGNORED',
          actorType: 'LINE_USER',
          actorId: normalizedUserId,
          occurredAt: at,
          details: {
            clientId: normalizedClientId,
            operation: enabled ? 'ENABLE' : 'DISABLE',
            sourceEventId: normalizedSourceEventId,
            commandSequence: normalizedCommandSequence,
            commandTimestampMs: normalizedCommandTimestamp,
            lastCommandSequence: current.lastCommandSequence,
            lastCommandTimestampMs: current.lastCommandTimestampMs,
          },
        });
        return current;
      }
      if (commandOrder === 0) {
        throw new DomainError(
          'AUTO_BOOST_COMMAND_ORDER_CONFLICT',
          'Auto Boost command sequence was reused by another event',
          { commandSequence: normalizedCommandSequence },
        );
      }
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new DomainError(
          'CONCURRENT_MODIFICATION',
          'Auto Boost profile revision changed',
          { expectedRevision, actualRevision: current.revision },
        );
      }
      if (enabled && !current.enabled && this.#hasActiveAutoBoostRestoreDrain(normalizedClientId)) {
        throw new DomainError(
          'AUTO_BOOST_RESTORE_PENDING',
          'รอบ Auto Boost ที่เริ่มแล้วกำลังรอคืนงบ กรุณารอให้คืนงบเสร็จก่อนเปิดรอบใหม่',
          { clientId: normalizedClientId, revision: current.revision },
        );
      }
      if (normalizedSourceEventId) {
        const reused = this.db.prepare(`
          SELECT client_id
          FROM auto_boost_profiles
          WHERE last_toggle_source_event_id = ?
        `).get(normalizedSourceEventId);
        if (reused) {
          throw new DomainError(
            'AUTO_BOOST_SOURCE_EVENT_CONFLICT',
            'Auto Boost toggle event was already used for another profile',
            { sourceEventId: normalizedSourceEventId },
          );
        }
      }

      if (current.enabled === enabled) {
        this.db.prepare(`
          UPDATE auto_boost_profiles
          SET last_toggle_source_event_id = ?, last_toggle_enabled = ?,
              last_command_sequence = ?, last_command_timestamp_ms = ?, updated_at = ?
          WHERE client_id = ? AND revision = ? AND enabled = ?
        `).run(
          normalizedSourceEventId,
          enabled ? 1 : 0,
          normalizedCommandSequence,
          normalizedCommandTimestamp,
          at,
          normalizedClientId,
          current.revision,
          enabled ? 1 : 0,
        );
        this.#insertAudit({
          eventType: 'AUTO_BOOST_PROFILE_TOGGLE_NOOP',
          actorType: 'LINE_USER',
          actorId: normalizedUserId,
          occurredAt: at,
          details: {
            clientId: normalizedClientId,
            revision: current.revision,
            activationGeneration: current.activationGeneration,
            enabled,
            sourceEventId: normalizedSourceEventId,
            commandSequence: normalizedCommandSequence,
            commandTimestampMs: normalizedCommandTimestamp,
          },
        });
        return this.getAutoBoostProfile({ clientId: normalizedClientId });
      }

      const nextGeneration = enabled
        ? current.activationGeneration + 1
        : current.activationGeneration;
      const result = this.db.prepare(`
        UPDATE auto_boost_profiles
        SET enabled = ?, activation_generation = ?,
            last_toggle_source_event_id = ?, last_toggle_enabled = ?,
            last_command_sequence = ?, last_command_timestamp_ms = ?, updated_at = ?
        WHERE client_id = ? AND revision = ? AND activation_generation = ? AND enabled = ?
      `).run(
        enabled ? 1 : 0,
        nextGeneration,
        normalizedSourceEventId,
        enabled ? 1 : 0,
        normalizedCommandSequence,
        normalizedCommandTimestamp,
        at,
        normalizedClientId,
        current.revision,
        current.activationGeneration,
        current.enabled ? 1 : 0,
      );
      if (result.changes !== 1) {
        throw new DomainError('CONCURRENT_MODIFICATION', 'Auto Boost profile changed concurrently');
      }

      let cancelledOccurrenceCount = 0;
      if (enabled && current.executionMode === 'DRY_RUN') {
        const cancelled = this.db.prepare(`
          UPDATE auto_boost_occurrences
          SET status = 'CANCELLED', lease_token = NULL, lease_expires_at = NULL,
              updated_at = ?, completed_at = ?
          WHERE client_id = ? AND revision = ? AND activation_generation = ?
            AND status = 'PENDING'
        `).run(
          at,
          at,
          normalizedClientId,
          current.revision,
          current.activationGeneration,
        );
        cancelledOccurrenceCount = Number(cancelled.changes);
      }
      if (!enabled && current.executionMode === 'DRY_RUN') {
        const cancelled = this.db.prepare(`
          UPDATE auto_boost_occurrences
          SET status = 'CANCELLED', lease_token = NULL, lease_expires_at = NULL,
              updated_at = ?, completed_at = ?
          WHERE client_id = ? AND revision = ? AND activation_generation = ?
            AND status = 'PENDING'
            AND (
              phase = 'BOOST'
              OR NOT EXISTS (
                SELECT 1
                FROM auto_boost_occurrences matching_boost
                WHERE matching_boost.client_id = auto_boost_occurrences.client_id
                  AND matching_boost.revision = auto_boost_occurrences.revision
                  AND matching_boost.activation_generation = auto_boost_occurrences.activation_generation
                  AND matching_boost.local_date = auto_boost_occurrences.local_date
                  AND matching_boost.block_index = auto_boost_occurrences.block_index
                  AND matching_boost.phase = 'BOOST'
                  AND matching_boost.status IN (
                    'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
                  )
              )
            )
        `).run(
          at,
          at,
          normalizedClientId,
          current.revision,
          current.activationGeneration,
        );
        cancelledOccurrenceCount = Number(cancelled.changes);
      }
      this.#insertAudit({
        eventType: enabled ? 'AUTO_BOOST_PROFILE_ENABLED' : 'AUTO_BOOST_PROFILE_DISABLED',
        actorType: 'LINE_USER',
        actorId: normalizedUserId,
        occurredAt: at,
        details: {
          clientId: normalizedClientId,
          revision: current.revision,
          fromActivationGeneration: current.activationGeneration,
          activationGeneration: nextGeneration,
          cancelledOccurrenceCount,
          sourceEventId: normalizedSourceEventId,
          commandSequence: normalizedCommandSequence,
          commandTimestampMs: normalizedCommandTimestamp,
        },
      });
      return this.getAutoBoostProfile({ clientId: normalizedClientId });
    });
  }

  #mapAutoBoostOccurrence(row) {
    return Object.freeze({
      id: row.id,
      clientId: row.client_id,
      revision: row.revision,
      activationGeneration: row.activation_generation,
      localDate: row.local_date,
      blockIndex: row.block_index,
      phase: row.phase,
      dueAt: row.due_at,
      deadlineAt: row.deadline_at,
      status: row.status,
      attemptCount: row.attempt_count,
      leaseToken: row.lease_token,
      leaseExpiresAt: row.lease_expires_at,
      lastAttemptAt: row.last_attempt_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    });
  }

  #autoBoostOccurrenceSelect() {
    return `
      SELECT id, client_id, revision, activation_generation, local_date,
             block_index, phase, due_at, deadline_at, status, attempt_count,
             lease_token, lease_expires_at, last_attempt_at, last_error,
             created_at, updated_at, completed_at
      FROM auto_boost_occurrences
    `;
  }

  getAutoBoostOccurrence(id) {
    const row = this.db.prepare(`
      ${this.#autoBoostOccurrenceSelect()}
      WHERE id = ?
    `).get(requiredString(id, 'id'));
    return row ? this.#mapAutoBoostOccurrence(row) : null;
  }

  getBlockingAutoBoostRestore({ clientId, beforeAt } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const cutoff = requiredIsoTime(beforeAt, 'beforeAt');
    const row = this.db.prepare(`
      SELECT required_restore.*
      FROM auto_boost_occurrences required_restore
      JOIN auto_boost_occurrences required_boost
        ON required_boost.client_id = required_restore.client_id
       AND required_boost.revision = required_restore.revision
       AND required_boost.activation_generation = required_restore.activation_generation
       AND required_boost.local_date = required_restore.local_date
       AND required_boost.block_index = required_restore.block_index
       AND required_boost.phase = 'BOOST'
      WHERE required_restore.client_id = ?
        AND required_restore.phase = 'RESTORE'
        AND required_restore.status IN ('PENDING', 'PROCESSING')
        AND required_restore.due_at <= ?
        AND required_boost.status IN (
          'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
        )
      ORDER BY required_restore.due_at ASC, required_restore.id ASC
      LIMIT 1
    `).get(normalizedClientId, cutoff);
    return row ? this.#mapAutoBoostOccurrence(row) : null;
  }

  materializeAutoBoostOccurrences({
    clientId,
    localDate: occurrenceLocalDate,
    intervals,
    blocks,
    now,
    deadlineMinutes,
  } = {}) {
    const normalizedClientId = requiredString(clientId, 'clientId');
    const normalizedLocalDate = localDate(occurrenceLocalDate);
    const normalizedIntervals = jsonArray(intervals ?? blocks, 'intervals');
    const at = requiredIsoTime(now, 'now');

    return this.#transaction(() => {
      const profile = this.getAutoBoostProfile({ clientId: normalizedClientId });
      if (!profile) {
        throw new DomainError('AUTO_BOOST_PROFILE_NOT_FOUND', 'Auto Boost profile was not found', {
          clientId: normalizedClientId,
        });
      }
      if (!profile.enabled || profile.activationGeneration < 1) {
        throw new DomainError(
          'AUTO_BOOST_PROFILE_DISABLED',
          'Auto Boost must be ON before occurrences can be materialized',
          { clientId: normalizedClientId, revision: profile.revision },
        );
      }
      const deadlineWindow = deadlineMinutes === undefined
        ? profile.leadMinutes
        : positiveInteger(deadlineMinutes, 'deadlineMinutes', 1_440);
      const deadlineMs = deadlineWindow * 60_000;
      const sortedIntervals = normalizedIntervals.map((interval, inputIndex) => {
        if (!interval || typeof interval !== 'object' || Array.isArray(interval)) {
          throw new DomainError('INVALID_REQUEST', 'Each interval must be an object', {
            field: `intervals[${inputIndex}]`,
          });
        }
        const startAt = requiredIsoTime(
          interval.boostAt ?? interval.startAt,
          `intervals[${inputIndex}].startAt`,
        );
        const endAt = requiredIsoTime(
          interval.restoreAt ?? interval.endAt,
          `intervals[${inputIndex}].endAt`,
        );
        if (Date.parse(endAt) <= Date.parse(startAt)) {
          throw new DomainError('INVALID_REQUEST', 'Interval endAt must be later than startAt', {
            field: `intervals[${inputIndex}].endAt`,
          });
        }
        const boostDeadlineAt = interval.boostDeadlineAt === undefined
          ? new Date(Date.parse(startAt) + deadlineMs).toISOString()
          : requiredIsoTime(interval.boostDeadlineAt, `intervals[${inputIndex}].boostDeadlineAt`);
        const restoreDeadlineAt = interval.restoreDeadlineAt === undefined
          ? new Date(Date.parse(endAt) + deadlineMs).toISOString()
          : requiredIsoTime(interval.restoreDeadlineAt, `intervals[${inputIndex}].restoreDeadlineAt`);
        if (Date.parse(boostDeadlineAt) < Date.parse(startAt)) {
          throw new DomainError('INVALID_REQUEST', 'boostDeadlineAt cannot be earlier than startAt');
        }
        if (Date.parse(restoreDeadlineAt) < Date.parse(endAt)) {
          throw new DomainError('INVALID_REQUEST', 'restoreDeadlineAt cannot be earlier than endAt');
        }
        return { startAt, endAt, boostDeadlineAt, restoreDeadlineAt };
      }).sort((left, right) => left.startAt.localeCompare(right.startAt)
        || left.endAt.localeCompare(right.endAt));

      for (let index = 1; index < sortedIntervals.length; index += 1) {
        if (Date.parse(sortedIntervals[index].startAt) < Date.parse(sortedIntervals[index - 1].endAt)) {
          throw new DomainError(
            'INVALID_REQUEST',
            'Materialized Auto Boost intervals must not overlap',
            { field: 'intervals', blockIndex: index },
          );
        }
      }

      let createdCount = 0;
      for (const [blockIndex, interval] of sortedIntervals.entries()) {
        const phases = [
          {
            phase: 'BOOST',
            dueAt: interval.startAt,
            deadlineAt: interval.boostDeadlineAt,
          },
          {
            phase: 'RESTORE',
            dueAt: interval.endAt,
            deadlineAt: interval.restoreDeadlineAt,
          },
        ];
        for (const phase of phases) {
          const id = `ab:${encodeURIComponent(normalizedClientId)}:r${profile.revision}`
            + `:g${profile.activationGeneration}:${normalizedLocalDate}:b${blockIndex}:${phase.phase}`;
          const inserted = this.db.prepare(`
            INSERT OR IGNORE INTO auto_boost_occurrences (
              id, client_id, revision, activation_generation, local_date,
              block_index, phase, due_at, deadline_at, status, attempt_count,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)
          `).run(
            id,
            normalizedClientId,
            profile.revision,
            profile.activationGeneration,
            normalizedLocalDate,
            blockIndex,
            phase.phase,
            phase.dueAt,
            phase.deadlineAt,
            at,
            at,
          );
          if (inserted.changes === 1) {
            createdCount += 1;
            continue;
          }
          const existing = this.getAutoBoostOccurrence(id);
          if (
            !existing
            || existing.dueAt !== phase.dueAt
            || existing.deadlineAt !== phase.deadlineAt
          ) {
            throw new DomainError(
              'AUTO_BOOST_OCCURRENCE_CONFLICT',
              'Deterministic Auto Boost occurrence has different timing',
              { occurrenceId: id },
            );
          }
        }
      }
      if (createdCount > 0) {
        this.#insertAudit({
          eventType: 'AUTO_BOOST_OCCURRENCES_MATERIALIZED',
          actorType: 'SYSTEM',
          occurredAt: at,
          details: {
            clientId: normalizedClientId,
            revision: profile.revision,
            activationGeneration: profile.activationGeneration,
            localDate: normalizedLocalDate,
            blockCount: sortedIntervals.length,
            occurrenceCount: createdCount,
          },
        });
      }
      return this.listAutoBoostOccurrences({
        clientId: normalizedClientId,
        revision: profile.revision,
        activationGeneration: profile.activationGeneration,
        localDate: normalizedLocalDate,
        limit: 1_000,
      });
    });
  }

  claimDueAutoBoostOccurrences({ now, limit = 20, leaseDurationMs } = {}) {
    const at = requiredIsoTime(now, 'now');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be between 1 and 1000');
    }
    const duration = leaseDuration(leaseDurationMs);
    const leaseExpiresAt = new Date(Date.parse(at) + duration).toISOString();

    return this.#transaction(() => {
      const overdue = this.db.prepare(`
        SELECT occurrence.id, occurrence.client_id, occurrence.revision,
               occurrence.activation_generation, occurrence.phase,
               occurrence.status, occurrence.attempt_count
        FROM auto_boost_occurrences occurrence
        JOIN auto_boost_profiles profile ON profile.client_id = occurrence.client_id
        WHERE profile.revision = occurrence.revision
          AND profile.activation_generation = occurrence.activation_generation
          AND occurrence.deadline_at < ?
          AND NOT (
            occurrence.phase = 'RESTORE'
            AND EXISTS (
              SELECT 1
              FROM auto_boost_occurrences matching_boost
              WHERE matching_boost.client_id = occurrence.client_id
                AND matching_boost.revision = occurrence.revision
                AND matching_boost.activation_generation = occurrence.activation_generation
                AND matching_boost.local_date = occurrence.local_date
                AND matching_boost.block_index = occurrence.block_index
                AND matching_boost.phase = 'BOOST'
                AND matching_boost.status IN (
                  'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
                )
            )
          )
          AND (
            occurrence.status = 'PENDING'
            OR (
              occurrence.status = 'PROCESSING'
              AND occurrence.lease_expires_at <= ?
            )
          )
        ORDER BY occurrence.deadline_at ASC, occurrence.id ASC
      `).all(at, at);
      for (const occurrence of overdue) {
        const outcomeUnknown = occurrence.phase === 'BOOST'
          && occurrence.status === 'PROCESSING';
        const terminalStatus = outcomeUnknown ? 'OUTCOME_UNKNOWN' : 'SKIPPED';
        const terminalError = outcomeUnknown
          ? 'BOOST delivery outcome unknown after processing lease expired'
          : 'Execution deadline elapsed';
        const skipped = this.db.prepare(`
          UPDATE auto_boost_occurrences
          SET status = ?, lease_token = NULL, lease_expires_at = NULL,
              last_error = ?, updated_at = ?, completed_at = ?
          WHERE id = ? AND deadline_at < ?
            AND (
              status = 'PENDING'
              OR (status = 'PROCESSING' AND lease_expires_at <= ?)
            )
        `).run(terminalStatus, terminalError, at, at, occurrence.id, at, at);
        if (skipped.changes === 1) {
          this.#insertAudit({
            eventType: outcomeUnknown
              ? 'AUTO_BOOST_OCCURRENCE_OUTCOME_UNKNOWN'
              : 'AUTO_BOOST_OCCURRENCE_SKIPPED',
            actorType: 'SYSTEM',
            occurredAt: at,
            details: {
              occurrenceId: occurrence.id,
              clientId: occurrence.client_id,
              revision: occurrence.revision,
              activationGeneration: occurrence.activation_generation,
              phase: occurrence.phase,
              reason: outcomeUnknown ? 'PROCESSING_LEASE_EXPIRED' : 'DEADLINE_ELAPSED',
            },
          });
        }
      }

      const candidates = this.db.prepare(`
        SELECT occurrence.id, occurrence.status
        FROM auto_boost_occurrences occurrence
        JOIN auto_boost_profiles profile ON profile.client_id = occurrence.client_id
        WHERE profile.execution_mode = 'DRY_RUN'
          AND profile.revision = occurrence.revision
          AND profile.activation_generation = occurrence.activation_generation
          AND (
            profile.enabled = 1
            OR occurrence.phase = 'RESTORE'
            OR occurrence.status = 'PROCESSING'
          )
          AND occurrence.due_at <= ?
          AND (
            occurrence.deadline_at >= ?
            OR (
              occurrence.phase = 'RESTORE'
              AND EXISTS (
                SELECT 1
                FROM auto_boost_occurrences completed_boost
                WHERE completed_boost.client_id = occurrence.client_id
                  AND completed_boost.revision = occurrence.revision
                  AND completed_boost.activation_generation = occurrence.activation_generation
                  AND completed_boost.local_date = occurrence.local_date
                  AND completed_boost.block_index = occurrence.block_index
                  AND completed_boost.phase = 'BOOST'
                  AND completed_boost.status IN ('DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN')
              )
            )
          )
          AND (
            occurrence.phase = 'BOOST'
            OR EXISTS (
              SELECT 1
              FROM auto_boost_occurrences matching_boost
              WHERE matching_boost.client_id = occurrence.client_id
                AND matching_boost.revision = occurrence.revision
                AND matching_boost.activation_generation = occurrence.activation_generation
                AND matching_boost.local_date = occurrence.local_date
                AND matching_boost.block_index = occurrence.block_index
                AND matching_boost.phase = 'BOOST'
                AND matching_boost.status NOT IN ('PENDING', 'PROCESSING')
            )
          )
          AND (
            occurrence.phase = 'RESTORE'
            OR NOT EXISTS (
              SELECT 1
              FROM auto_boost_occurrences required_restore
              JOIN auto_boost_occurrences required_boost
                ON required_boost.client_id = required_restore.client_id
               AND required_boost.revision = required_restore.revision
               AND required_boost.activation_generation = required_restore.activation_generation
               AND required_boost.local_date = required_restore.local_date
               AND required_boost.block_index = required_restore.block_index
               AND required_boost.phase = 'BOOST'
              WHERE required_restore.client_id = occurrence.client_id
                AND required_restore.phase = 'RESTORE'
                AND required_restore.status IN ('PENDING', 'PROCESSING')
                AND required_restore.due_at <= occurrence.due_at
                AND required_boost.status IN (
                  'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
                )
            )
          )
          AND (
            occurrence.status = 'PENDING'
            OR (
              occurrence.status = 'PROCESSING'
              AND occurrence.lease_expires_at <= ?
            )
          )
        ORDER BY occurrence.due_at ASC,
          CASE occurrence.phase WHEN 'RESTORE' THEN 0 ELSE 1 END ASC,
          occurrence.id ASC
        LIMIT ?
      `).all(at, at, at, limit);

      const claimed = [];
      for (const candidate of candidates) {
        const leaseToken = randomUUID();
        const result = this.db.prepare(`
          UPDATE auto_boost_occurrences
          SET status = 'PROCESSING', attempt_count = attempt_count + 1,
              lease_token = ?, lease_expires_at = ?, last_attempt_at = ?,
              last_error = NULL, updated_at = ?, completed_at = NULL
          WHERE id = ?
            AND due_at <= ?
            AND (
              deadline_at >= ?
              OR (
                phase = 'RESTORE'
                AND EXISTS (
                  SELECT 1
                  FROM auto_boost_occurrences completed_boost
                  WHERE completed_boost.client_id = auto_boost_occurrences.client_id
                    AND completed_boost.revision = auto_boost_occurrences.revision
                    AND completed_boost.activation_generation = auto_boost_occurrences.activation_generation
                    AND completed_boost.local_date = auto_boost_occurrences.local_date
                    AND completed_boost.block_index = auto_boost_occurrences.block_index
                    AND completed_boost.phase = 'BOOST'
                    AND completed_boost.status IN ('DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN')
                )
              )
            )
            AND (
              status = 'PENDING'
              OR (status = 'PROCESSING' AND lease_expires_at <= ?)
            )
            AND (
              phase = 'RESTORE'
              OR NOT EXISTS (
                SELECT 1
                FROM auto_boost_occurrences required_restore
                JOIN auto_boost_occurrences required_boost
                  ON required_boost.client_id = required_restore.client_id
                 AND required_boost.revision = required_restore.revision
                 AND required_boost.activation_generation = required_restore.activation_generation
                 AND required_boost.local_date = required_restore.local_date
                 AND required_boost.block_index = required_restore.block_index
                 AND required_boost.phase = 'BOOST'
                WHERE required_restore.client_id = auto_boost_occurrences.client_id
                  AND required_restore.phase = 'RESTORE'
                  AND required_restore.status IN ('PENDING', 'PROCESSING')
                  AND required_restore.due_at <= auto_boost_occurrences.due_at
                  AND required_boost.status IN (
                    'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN'
                  )
              )
            )
        `).run(leaseToken, leaseExpiresAt, at, at, candidate.id, at, at, at);
        if (result.changes !== 1) continue;
        const occurrence = this.getAutoBoostOccurrence(candidate.id);
        this.#insertAudit({
          eventType: 'AUTO_BOOST_OCCURRENCE_CLAIMED',
          actorType: 'SYSTEM',
          occurredAt: at,
          details: {
            occurrenceId: occurrence.id,
            clientId: occurrence.clientId,
            revision: occurrence.revision,
            activationGeneration: occurrence.activationGeneration,
            phase: occurrence.phase,
            attemptCount: occurrence.attemptCount,
            leaseExpiresAt: occurrence.leaseExpiresAt,
            reclaimed: candidate.status === 'PROCESSING',
          },
        });
        claimed.push(occurrence);
      }
      return claimed;
    });
  }

  /** Release claimed work so a prerequisite can finish before it is retried. */
  releaseAutoBoostOccurrence({ id, leaseToken, now, error = null } = {}) {
    const normalizedId = requiredString(id, 'id');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const at = requiredIsoTime(now, 'now');
    const normalizedError = error === null || error === undefined
      ? null
      : String(error).slice(0, 1_000);

    return this.#transaction(() => {
      const current = this.getAutoBoostOccurrence(normalizedId);
      if (!current) {
        throw new DomainError(
          'AUTO_BOOST_OCCURRENCE_NOT_FOUND',
          'Auto Boost occurrence was not found',
          { occurrenceId: normalizedId },
        );
      }
      if (current.status !== 'PROCESSING') {
        throw new DomainError(
          'AUTO_BOOST_OCCURRENCE_NOT_PROCESSING',
          'Auto Boost occurrence is not in PROCESSING state',
          { occurrenceId: normalizedId, status: current.status },
        );
      }
      if (current.leaseToken !== normalizedLeaseToken) {
        throw new DomainError(
          'AUTO_BOOST_LEASE_MISMATCH',
          'Auto Boost occurrence lease belongs to another worker',
          { occurrenceId: normalizedId },
        );
      }
      if (!current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= Date.parse(at)) {
        throw new DomainError(
          'AUTO_BOOST_LEASE_EXPIRED',
          'Auto Boost occurrence lease has expired',
          { occurrenceId: normalizedId, leaseExpiresAt: current.leaseExpiresAt },
        );
      }
      const result = this.db.prepare(`
        UPDATE auto_boost_occurrences
        SET status = 'PENDING', lease_token = NULL, lease_expires_at = NULL,
            last_error = ?, updated_at = ?, completed_at = NULL
        WHERE id = ? AND status = 'PROCESSING' AND lease_token = ?
          AND lease_expires_at > ?
      `).run(normalizedError, at, normalizedId, normalizedLeaseToken, at);
      if (result.changes !== 1) {
        throw new DomainError(
          'CONCURRENT_MODIFICATION',
          'Auto Boost occurrence lease changed concurrently',
          { occurrenceId: normalizedId },
        );
      }
      this.#insertAudit({
        eventType: 'AUTO_BOOST_OCCURRENCE_DEFERRED',
        actorType: 'SYSTEM',
        occurredAt: at,
        details: {
          occurrenceId: current.id,
          clientId: current.clientId,
          revision: current.revision,
          activationGeneration: current.activationGeneration,
          phase: current.phase,
          attemptCount: current.attemptCount,
          error: normalizedError,
        },
      });
      return this.getAutoBoostOccurrence(normalizedId);
    });
  }

  finishAutoBoostOccurrence({ id, leaseToken, status, now, error = null } = {}) {
    const normalizedId = requiredString(id, 'id');
    const normalizedLeaseToken = requiredString(leaseToken, 'leaseToken');
    const normalizedStatus = requiredString(status, 'status');
    if (!AUTO_BOOST_TERMINAL_STATUSES.has(normalizedStatus)) {
      throw new DomainError(
        'INVALID_REQUEST',
        'status must be DRY_RUN_COMPLETED, OUTCOME_UNKNOWN, SKIPPED, or FAILED',
        { field: 'status', value: normalizedStatus },
      );
    }
    const at = requiredIsoTime(now, 'now');
    const normalizedError = error === null || error === undefined
      ? null
      : String(error).slice(0, 1_000);

    return this.#transaction(() => {
      const current = this.getAutoBoostOccurrence(normalizedId);
      if (!current) {
        throw new DomainError(
          'AUTO_BOOST_OCCURRENCE_NOT_FOUND',
          'Auto Boost occurrence was not found',
          { occurrenceId: normalizedId },
        );
      }
      if (current.status !== 'PROCESSING') {
        throw new DomainError(
          'AUTO_BOOST_OCCURRENCE_NOT_PROCESSING',
          'Auto Boost occurrence is not in PROCESSING state',
          { occurrenceId: normalizedId, status: current.status },
        );
      }
      if (current.leaseToken !== normalizedLeaseToken) {
        throw new DomainError(
          'AUTO_BOOST_LEASE_MISMATCH',
          'Auto Boost occurrence lease belongs to another worker',
          { occurrenceId: normalizedId },
        );
      }
      if (!current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= Date.parse(at)) {
        throw new DomainError(
          'AUTO_BOOST_LEASE_EXPIRED',
          'Auto Boost occurrence lease has expired',
          { occurrenceId: normalizedId, leaseExpiresAt: current.leaseExpiresAt },
        );
      }

      const result = this.db.prepare(`
        UPDATE auto_boost_occurrences
        SET status = ?, lease_token = NULL, lease_expires_at = NULL,
            last_error = ?, updated_at = ?, completed_at = ?
        WHERE id = ? AND status = 'PROCESSING' AND lease_token = ?
          AND lease_expires_at > ?
      `).run(
        normalizedStatus,
        normalizedError,
        at,
        at,
        normalizedId,
        normalizedLeaseToken,
        at,
      );
      if (result.changes !== 1) {
        throw new DomainError(
          'CONCURRENT_MODIFICATION',
          'Auto Boost occurrence lease changed concurrently',
          { occurrenceId: normalizedId },
        );
      }
      this.#insertAudit({
        eventType: `AUTO_BOOST_OCCURRENCE_${normalizedStatus}`,
        actorType: 'SYSTEM',
        occurredAt: at,
        details: {
          occurrenceId: current.id,
          clientId: current.clientId,
          revision: current.revision,
          activationGeneration: current.activationGeneration,
          phase: current.phase,
          attemptCount: current.attemptCount,
          status: normalizedStatus,
          error: normalizedError,
        },
      });
      return this.getAutoBoostOccurrence(normalizedId);
    });
  }

  listAutoBoostOccurrences({
    clientId,
    revision,
    activationGeneration,
    localDate: occurrenceLocalDate,
    status,
    phase,
    limit = 100,
  } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be between 1 and 1000');
    }
    const clauses = [];
    const parameters = [];
    if (clientId !== undefined) {
      clauses.push('client_id = ?');
      parameters.push(requiredString(clientId, 'clientId'));
    }
    if (revision !== undefined) {
      clauses.push('revision = ?');
      parameters.push(positiveInteger(revision, 'revision'));
    }
    if (activationGeneration !== undefined) {
      clauses.push('activation_generation = ?');
      parameters.push(positiveInteger(activationGeneration, 'activationGeneration'));
    }
    if (occurrenceLocalDate !== undefined) {
      clauses.push('local_date = ?');
      parameters.push(localDate(occurrenceLocalDate));
    }
    if (status !== undefined) {
      const normalizedStatus = requiredString(status, 'status');
      const allowed = new Set([
        'PENDING', 'PROCESSING', 'DRY_RUN_COMPLETED', 'OUTCOME_UNKNOWN', 'SKIPPED',
        'FAILED', 'CANCELLED',
      ]);
      if (!allowed.has(normalizedStatus)) {
        throw new DomainError('INVALID_REQUEST', 'status is not a valid Auto Boost status');
      }
      clauses.push('status = ?');
      parameters.push(normalizedStatus);
    }
    if (phase !== undefined) {
      const normalizedPhase = requiredString(phase, 'phase');
      if (!['BOOST', 'RESTORE'].includes(normalizedPhase)) {
        throw new DomainError('INVALID_REQUEST', 'phase must be BOOST or RESTORE');
      }
      clauses.push('phase = ?');
      parameters.push(normalizedPhase);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`
      ${this.#autoBoostOccurrenceSelect()}
      ${where}
      ORDER BY due_at ASC,
        CASE phase WHEN 'RESTORE' THEN 0 ELSE 1 END ASC,
        id ASC
      LIMIT ?
    `).all(...parameters, limit).map((row) => this.#mapAutoBoostOccurrence(row));
  }

  #mapCreatorPolicy(row) {
    if (!row) return null;
    return Object.freeze({
      clientId: row.client_id,
      revision: row.revision,
      capMinor: row.campaign_cap_minor,
      campaignCapMinor: row.campaign_cap_minor,
      clientDailyCapMinor: row.client_day_cap_minor,
      thresholdBps: row.threshold_bps,
      increaseBps: row.increase_bps,
      timezone: row.timezone,
      mode: row.mode,
      executionEnabled: row.execution_enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  getCreatorPolicy({ clientId = CREATOR_POLICY_DEFAULTS.clientId } = {}) {
    assertCreatorPolicyClient(clientId);
    return this.#mapCreatorPolicy(this.db.prepare(`
      SELECT * FROM creator_auto_policies WHERE client_id = ?
    `).get(clientId));
  }

  ensureCreatorPolicy({ clientId = CREATOR_POLICY_DEFAULTS.clientId, now = new Date() } = {}) {
    assertCreatorPolicyClient(clientId);
    const at = requiredIsoTime(now, 'now');
    this.#transaction(() => {
      const result = this.db.prepare(`
        INSERT INTO creator_auto_policies
          (client_id, revision, campaign_cap_minor, client_day_cap_minor,
           threshold_bps, increase_bps, timezone, mode, execution_enabled, created_at, updated_at)
        VALUES (?, 1, ?, ?, 8000, 2000, 'Asia/Bangkok', 'AUTO_PENDING_TEST', 0, ?, ?)
        ON CONFLICT(client_id) DO NOTHING
      `).run(clientId, CREATOR_POLICY_DEFAULTS.capMinor, CREATOR_POLICY_DEFAULTS.capMinor, at, at);
      if (result.changes === 1) this.#insertAudit({
        eventType: 'CREATOR_POLICY_INITIALIZED', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId, capMinor: CREATOR_POLICY_DEFAULTS.capMinor, executionEnabled: false },
      });
    });
    return this.getCreatorPolicy({ clientId });
  }

  ensureAllmars77CreatorWebPolicy({ now = new Date() } = {}) {
    const clientId = ALLMARS77_CREATOR_POLICY_CLIENT, at = requiredIsoTime(now, 'now');
    this.#transaction(() => {
      const inserted = this.db.prepare(`INSERT INTO creator_auto_policies
        (client_id,revision,campaign_cap_minor,client_day_cap_minor,threshold_bps,increase_bps,timezone,mode,execution_enabled,created_at,updated_at)
        VALUES (?,1,?,?,8000,2000,'Asia/Bangkok','AUTO_PENDING_TEST',0,?,?) ON CONFLICT(client_id) DO NOTHING`)
        .run(clientId, ALLMARS77_INITIAL_CAP_MINOR, ALLMARS77_INITIAL_CAP_MINOR, at, at);
      if (inserted.changes === 1) this.#insertAudit({ eventType: 'CREATOR_POLICY_INITIALIZED', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId, capMinor: ALLMARS77_INITIAL_CAP_MINOR, executionEnabled: false, source: 'USER_CONFIRMED_INITIAL_CAP' } });
    });
    return this.getCreatorWebPolicyState({ clientId });
  }

  #getHeldCreatorWebLease(clientId) {
    return this.db.prepare(`
      SELECT operation_id FROM creator_web_policy_leases
      WHERE client_id = ? AND quarantined_by_recovery_id IS NULL AND ${MYUSHOP4_RECOVERY_COLUMN} IS NULL
        AND (outcome IS NULL OR outcome = 'OUTCOME_UNKNOWN')
    `).get(clientId);
  }

  getCreatorWebPolicyState({ clientId = CREATOR_POLICY_DEFAULTS.clientId } = {}) {
    assertCreatorWebPolicyClient(clientId);
    const row = this.db.prepare(`
      SELECT p.*,
        (EXISTS(SELECT 1 FROM creator_web_policy_leases l
          WHERE l.client_id = p.client_id AND l.quarantined_by_recovery_id IS NULL AND l.${MYUSHOP4_RECOVERY_COLUMN} IS NULL
            AND (l.outcome IS NULL OR l.outcome = 'OUTCOME_UNKNOWN'))
         OR EXISTS(SELECT 1 FROM creator_budget_tests t WHERE t.client_id = p.client_id AND t.lock_held = 1)) AS policy_locked
      FROM creator_auto_policies p WHERE p.client_id = ?
    `).get(clientId);
    if (!row) return null;
    const { table, annotation } = creatorUnknownRecoverySchema(clientId);
    const recovery = this.db.prepare(`SELECT r.recovery_id,r.new_campaign_id FROM ${table} r
      JOIN creator_web_policy_leases l ON l.${annotation}=r.recovery_id WHERE r.client_id=?
      ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1`).get(clientId);
    return { policy: this.#mapCreatorPolicy(row), locked: row.policy_locked === 1,
      ...(recovery ? { writeCampaignId: recovery.new_campaign_id, recoveryId: recovery.recovery_id } : {}) };
  }

  recoverCreatorWebUnknownLease({ clientId, recoveryId, operatorUserId, oldOperationId, oldCampaignId, newCampaignId,
    revision, acknowledgedUnknown, now } = {}) {
    const myu = clientId === MYUSHOP4_CREATOR_POLICY_CLIENT;
    if ((!myu && clientId !== BUBPA_SHOP189_CREATOR_POLICY_CLIENT) || !validCreatorWebOperationId(recoveryId) ||
      !validCreatorWebOperationId(oldOperationId) || typeof oldCampaignId !== 'string' || typeof newCampaignId !== 'string' ||
      !CREATOR_WEB_CAMPAIGN_ID.test(oldCampaignId) || !CREATOR_WEB_CAMPAIGN_ID.test(newCampaignId) ||
      oldCampaignId === newCampaignId || acknowledgedUnknown !== true) throw new DomainError('INVALID_REQUEST', 'Invalid Creator UNKNOWN recovery proof');
    if (myu && (oldOperationId !== MYUSHOP4_RECOVERY_OLD_OPERATION || oldCampaignId !== MYUSHOP4_RECOVERY_OLD_CAMPAIGN)) {
      throw new DomainError('CREATOR_WEB_RECOVERY_CONFLICT', 'Unapproved Myushop4 historical operation');
    }
    const { table, annotation } = creatorUnknownRecoverySchema(clientId);
    positiveInteger(operatorUserId, 'operatorUserId');
    positiveInteger(revision, 'revision');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const existing = this.db.prepare(`SELECT * FROM ${table} WHERE recovery_id=? OR old_operation_id=?`)
        .all(recoveryId, oldOperationId);
      const receipt = () => ({ clientId, recoveryId, oldOperationId, oldCampaignId, newCampaignId, status: 'QUARANTINED',
        historicalOutcome: 'OUTCOME_UNKNOWN', locked: this.getCreatorWebPolicyState({ clientId }).locked });
      if (existing.length) {
        const row = existing[0];
        const lease = this.db.prepare(`SELECT ${annotation} AS recovery_id FROM creator_web_policy_leases WHERE operation_id=? AND client_id=?`).get(oldOperationId, clientId);
        if (existing.length !== 1 || row.recovery_id !== recoveryId || row.client_id !== clientId || row.old_operation_id !== oldOperationId ||
          row.old_campaign_id !== oldCampaignId || row.new_campaign_id !== newCampaignId || row.policy_revision !== revision ||
          row.operator_user_id !== operatorUserId || row.acknowledged_unknown !== 1 || lease?.recovery_id !== recoveryId) {
          throw new DomainError('CREATOR_WEB_RECOVERY_CONFLICT', 'Creator UNKNOWN recovery cannot be overwritten');
        }
        return receipt();
      }
      const state = this.getCreatorWebPolicyState({ clientId });
      const lease = this.db.prepare('SELECT * FROM creator_web_policy_leases WHERE operation_id=? AND client_id=?').get(oldOperationId, clientId);
      const proof = this.db.prepare('SELECT state FROM creator_web_auto_line_deliveries WHERE operation_id=? AND client_id=?').get(oldOperationId, clientId);
      const held = this.#getHeldCreatorWebLease(clientId);
      const priorRecovery = state?.recoveryId ? this.db.prepare(`SELECT created_at FROM ${table} WHERE recovery_id=? AND client_id=?`).get(state.recoveryId, clientId) : null;
      if (!state || state.policy.revision !== revision || !lease || lease.policy_revision !== revision || lease.outcome !== 'OUTCOME_UNKNOWN' ||
        creatorLeaseQuarantined(lease) || proof?.state !== 'RESERVED' || held?.operation_id !== oldOperationId ||
        (myu && (state.writeCampaignId || (lease.campaign_id !== null && lease.campaign_id !== oldCampaignId))) ||
        this.db.prepare('SELECT 1 FROM creator_budget_tests WHERE client_id=? AND lock_held=1').get(clientId) ||
        at < lease.outcome_at || at < state.policy.updatedAt ||
        (state.writeCampaignId && (state.writeCampaignId !== oldCampaignId || lease.campaign_id !== oldCampaignId || !priorRecovery || at < priorRecovery.created_at))) {
        throw new DomainError('CREATOR_WEB_RECOVERY_CONFLICT', 'Creator UNKNOWN recovery evidence is stale or unavailable');
      }
      this.db.prepare(`INSERT INTO ${table}
        (recovery_id,client_id,old_operation_id,old_campaign_id,new_campaign_id,policy_revision,operator_user_id,acknowledged_unknown,created_at)
        VALUES (?,?,?,?,?,?,?,1,?)`).run(recoveryId, clientId, oldOperationId, oldCampaignId, newCampaignId, revision, operatorUserId, at);
      const changed = this.db.prepare(`UPDATE creator_web_policy_leases SET ${annotation}=?
        WHERE operation_id=? AND client_id=? AND policy_revision=? AND outcome='OUTCOME_UNKNOWN'
          AND quarantined_by_recovery_id IS NULL AND ${MYUSHOP4_RECOVERY_COLUMN} IS NULL`)
        .run(recoveryId, oldOperationId, clientId, revision);
      if (changed.changes !== 1) throw new DomainError('CREATOR_WEB_RECOVERY_CONFLICT', 'Creator UNKNOWN recovery changed concurrently');
      this.#insertAudit({ eventType: 'CREATOR_WEB_UNKNOWN_QUARANTINED', actorType: 'WEB_USER', actorId: String(operatorUserId), occurredAt: at,
        details: { clientId, recoveryId, oldOperationId, oldCampaignId, newCampaignId, policyRevision: revision, historicalOutcome: 'OUTCOME_UNKNOWN',
          acknowledgedUnknown: true, noBudgetChange: true, noSuccessNotice: true } });
      return receipt();
    });
  }

  updateCreatorWebCap({ clientId = CREATOR_POLICY_DEFAULTS.clientId, revision, capMinor, actorUserId, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    const extra = clientId !== CREATOR_POLICY_DEFAULTS.clientId;
    if (!extra || revision !== 0) positiveInteger(revision, 'revision');
    positiveInteger(actorUserId, 'actorUserId');
    assertCreatorCapMinor(capMinor);
    const at = requiredIsoTime(now, 'now');
    // BEGIN IMMEDIATE holds the same SQLite writer lock used by the website
    // budget lease, one-shot budget test, and legacy LINE cap confirmations.
    return this.#transaction(() => {
      const state = this.getCreatorWebPolicyState({ clientId });
      const policy = state?.policy;
      if (!policy && extra && revision === 0) {
        // The absence of a user-supplied cap is an intentional OFF state.
        // Never initialize an extra Creator from Ppan's cap or a system default.
        this.db.prepare(`
          INSERT INTO creator_auto_policies
            (client_id, revision, campaign_cap_minor, client_day_cap_minor,
             threshold_bps, increase_bps, timezone, mode, execution_enabled, created_at, updated_at)
          VALUES (?, 1, ?, ?, 8000, 2000, 'Asia/Bangkok', 'AUTO_PENDING_TEST', 0, ?, ?)
        `).run(clientId, capMinor, capMinor, at, at);
        this.#insertAudit({ eventType: 'CREATOR_WEB_CAP_CHANGED', actorType: 'WEB_USER', actorId: String(actorUserId),
          occurredAt: at, details: { clientId, previousCampaignCapMinor: null, previousClientDailyCapMinor: null, capMinor, revision: 1 } });
        return this.getCreatorWebPolicyState({ clientId });
      }
      if (!policy || policy.revision !== revision || at < policy.updatedAt) {
        throw new DomainError('POLICY_CHANGED', 'Creator policy changed; reload before saving');
      }
      if (state.locked) throw new DomainError('POLICY_LOCKED', 'A Creator budget operation still holds the cap');
      if (policy.campaignCapMinor === capMinor && policy.clientDailyCapMinor === capMinor) return state;
      if (!Number.isSafeInteger(revision + 1)) throw new DomainError('POLICY_CHANGED', 'Creator policy revision is unavailable');
      const result = this.db.prepare(`
        UPDATE creator_auto_policies
        SET revision = revision + 1, campaign_cap_minor = ?, client_day_cap_minor = ?, updated_at = ?
        WHERE client_id = ? AND revision = ?
      `).run(capMinor, capMinor, at, clientId, revision);
      if (result.changes !== 1) throw new DomainError('POLICY_CHANGED', 'Creator policy changed during save');
      this.#insertAudit({
        eventType: 'CREATOR_WEB_CAP_CHANGED', actorType: 'WEB_USER', actorId: String(actorUserId), occurredAt: at,
        details: { clientId, previousCampaignCapMinor: policy.campaignCapMinor,
          previousClientDailyCapMinor: policy.clientDailyCapMinor, capMinor, revision: revision + 1 },
      });
      return this.getCreatorWebPolicyState({ clientId });
    });
  }

  acquireCreatorWebPolicyLease({ clientId = CREATOR_POLICY_DEFAULTS.clientId, operationId, revision, now,
    autoBudget, lineRecipientUserId, campaignId } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorWebOperationId(operationId)) {
      throw new DomainError('INVALID_REQUEST', 'operationId must be a canonical UUID');
    }
    const auto = autoBudget === undefined ? null : parseCreatorWebAutoBudget(autoBudget, clientId);
    if ((autoBudget !== undefined && !auto) || (!auto && lineRecipientUserId !== undefined)) {
      throw new DomainError('INVALID_REQUEST', 'Invalid Creator automation notice proof');
    }
    positiveInteger(revision, 'revision');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      if (this.db.prepare('SELECT 1 FROM creator_web_not_sent_cancellations WHERE operation_id=?').get(operationId)) {
        throw new DomainError('CREATOR_WEB_ACQUIRE_CANCELLED', 'Creator acquisition was durably cancelled');
      }
      const existing = this.db.prepare('SELECT * FROM creator_web_policy_leases WHERE operation_id = ?').get(operationId);
      if (creatorLeaseQuarantined(existing)) throw new DomainError('CREATOR_WEB_LEASE_QUARANTINED', 'Creator UNKNOWN operation was quarantined and cannot be retried');
      const state = this.getCreatorWebPolicyState({ clientId });
      if (state?.writeCampaignId ? campaignId !== state.writeCampaignId : campaignId !== undefined) {
        throw new DomainError('CREATOR_WEB_CAMPAIGN_RESTRICTED', 'Creator recovery only permits the explicitly verified replacement campaign');
      }
      const policy = state?.policy;
      const { table } = creatorUnknownRecoverySchema(clientId);
      const recoveryAt = state?.recoveryId ? this.db.prepare(`SELECT created_at FROM ${table} WHERE recovery_id=? AND client_id=?`).get(state.recoveryId, clientId)?.created_at : null;
      if (!policy || policy.revision !== revision || policy.mode !== CREATOR_POLICY_DEFAULTS.mode
        || policy.executionEnabled !== false || at < policy.updatedAt || (state.recoveryId && (!recoveryAt || at < recoveryAt))) {
        throw new DomainError('CREATOR_WEB_POLICY_CHANGED', 'Creator web policy changed or unavailable');
      }
      if (auto) {
        const owners = this.listLineApprovers({ clientId: CREATOR_POLICY_DEFAULTS.clientId });
        if (!validCreatorLineRecipient(lineRecipientUserId) || owners.length !== 1 || owners[0].active !== true ||
          owners[0].lineUserId !== lineRecipientUserId) {
          throw new DomainError('CREATOR_WEB_AUTO_LINE_NOT_READY', 'Creator automation LINE recipient is not verified');
        }
        if (auto.targetBudgetMinor > policy.campaignCapMinor || auto.targetBudgetMinor > policy.clientDailyCapMinor) {
          throw new DomainError('CREATOR_WEB_POLICY_CHANGED', 'Creator automation target exceeds the cap');
        }
      }
      if (existing) {
        const delivery = this.db.prepare('SELECT * FROM creator_web_auto_line_deliveries WHERE operation_id = ?').get(operationId);
        if (existing.client_id !== clientId || existing.policy_revision !== revision || existing.outcome !== null || at < existing.acquired_at ||
          existing.campaign_id !== (campaignId ?? null)) {
          throw new DomainError('CREATOR_WEB_LEASE_CONFLICT', 'Creator web lease cannot be acquired again');
        }
        if (Boolean(delivery) !== Boolean(auto) || (auto && (delivery.client_id !== clientId || delivery.state !== 'RESERVED' ||
          delivery.recipient_user_id !== lineRecipientUserId || delivery.previous_budget_minor !== auto.previousBudgetMinor ||
          delivery.target_budget_minor !== auto.targetBudgetMinor || delivery.rounding !== (auto.rounding ?? 'exact-satang')))) {
          throw new DomainError('CREATOR_WEB_LEASE_CONFLICT', 'Creator automation proof cannot be overwritten');
        }
        if (at >= existing.expires_at) throw new DomainError('CREATOR_WEB_LEASE_EXPIRED', 'Creator web lease has expired');
        return { ...state, policy, locked: true, operationId, expiresAt: existing.expires_at };
      }
      if (state.locked) {
        throw new DomainError('CREATOR_WEB_POLICY_LOCKED', 'Another Creator budget operation holds the policy');
      }
      const expiresAt = new Date(Date.parse(at) + CREATOR_WEB_LEASE_MS).toISOString();
      this.db.prepare(`
        INSERT INTO creator_web_policy_leases (operation_id, client_id, policy_revision, acquired_at, expires_at, campaign_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(operationId, clientId, revision, at, expiresAt, campaignId ?? null);
      if (auto) {
        this.db.prepare(`
          INSERT INTO creator_web_auto_line_deliveries (operation_id, client_id, recipient_user_id, previous_budget_minor,
            target_budget_minor, rounding, retry_key, message_text, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED')
        `).run(operationId, clientId, lineRecipientUserId, auto.previousBudgetMinor, auto.targetBudgetMinor,
          auto.rounding ?? 'exact-satang', randomUUID(), creatorAutoLineMessage({ clientId, ...auto }));
      }
      this.#insertAudit({ eventType: 'CREATOR_WEB_POLICY_LEASE_ACQUIRED', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId, operationId, policyRevision: revision, expiresAt, ...(auto ? { source: 'AUTO_BUDGET' } : {}),
          ...(auto?.rounding ? { rounding: auto.rounding } : {}) } });
      return { ...state, policy, locked: true, operationId, expiresAt };
    });
  }

  finishCreatorWebPolicyLease({ clientId = CREATOR_POLICY_DEFAULTS.clientId, operationId, outcome, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorWebOperationId(operationId) || !CREATOR_WEB_OUTCOMES.has(outcome)) {
      throw new DomainError('INVALID_REQUEST', 'Creator web lease outcome is invalid');
    }
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const existing = this.db.prepare(`
        SELECT * FROM creator_web_policy_leases WHERE operation_id = ? AND client_id = ?
      `).get(operationId, clientId);
      if (!existing) throw new DomainError('CREATOR_WEB_LEASE_NOT_FOUND', 'Creator web lease not found');
      if (creatorLeaseQuarantined(existing)) throw new DomainError('CREATOR_WEB_LEASE_QUARANTINED', 'Creator UNKNOWN operation was quarantined and remains unresolved');
      if (at < existing.acquired_at || (existing.outcome_at !== null && at < existing.outcome_at)) {
        throw new DomainError('CREATOR_WEB_LEASE_CONFLICT', 'Creator web lease outcome time is invalid');
      }
      if (existing.outcome === outcome) return { operationId, outcome, locked: outcome === 'OUTCOME_UNKNOWN' };
      // An ambiguous send may later be proven applied. Never downgrade it to
      // a claim of no send or rejection, and never change a terminal outcome.
      if (existing.outcome !== null && !(existing.outcome === 'OUTCOME_UNKNOWN' && outcome === 'APPLIED_VERIFIED')) {
        throw new DomainError('CREATOR_WEB_LEASE_CONFLICT', 'Creator web lease outcome cannot be overwritten');
      }
      this.db.prepare(`
        UPDATE creator_web_policy_leases SET outcome = ?, outcome_at = ? WHERE operation_id = ? AND client_id = ?
      `).run(outcome, at, operationId, clientId);
      const autoDelivery = this.db.prepare('SELECT state FROM creator_web_auto_line_deliveries WHERE operation_id = ? AND client_id = ?')
        .get(operationId, clientId);
      if (autoDelivery && outcome === 'APPLIED_VERIFIED') {
        const expired = Date.parse(at) - Date.parse(existing.acquired_at) >= CREATOR_AUTO_LINE_RETRY_WINDOW_MS;
        this.db.prepare(`UPDATE creator_web_auto_line_deliveries SET state = ?, verified_at = ?, next_attempt_at = ?
          WHERE operation_id = ? AND client_id = ? AND state = 'RESERVED'`).run(expired ? 'EXPIRED' : 'PENDING', at, expired ? null : at, operationId, clientId);
        if (expired && autoDelivery.state === 'RESERVED') this.#insertAudit({ eventType: 'CREATOR_WEB_AUTO_LINE_STALE_HANDOFF', actorType: 'SYSTEM', occurredAt: at,
          details: { clientId, operationId, status: 'EXPIRED', financialOutcome: 'APPLIED_VERIFIED', noSuccessNotice: true } });
      } else if (autoDelivery && outcome !== 'OUTCOME_UNKNOWN') {
        this.db.prepare(`UPDATE creator_web_auto_line_deliveries SET state = 'NOT_APPLIED'
          WHERE operation_id = ? AND client_id = ? AND state = 'RESERVED'`).run(operationId, clientId);
      } else if (!autoDelivery && clientId === CREATOR_POLICY_DEFAULTS.clientId && CREATOR_WEB_NOTICE_OUTCOMES.has(outcome)) {
        // Preserve the original Ppan manual result lane. No extra manual
        // result is routed through it, even if Auto is separately authorized.
        this.db.prepare(`
          INSERT INTO creator_web_line_notices (operation_id, client_id, outcome, created_at)
          VALUES (?, ?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET outcome = excluded.outcome
          WHERE creator_web_line_notices.claimed_at IS NULL
            AND creator_web_line_notices.outcome = 'OUTCOME_UNKNOWN' AND excluded.outcome = 'APPLIED_VERIFIED'
        `).run(operationId, clientId, outcome, at);
      }
      this.#insertAudit({ eventType: 'CREATOR_WEB_POLICY_LEASE_OUTCOME', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId, operationId, outcome, lockHeld: outcome === 'OUTCOME_UNKNOWN' } });
      return { operationId, outcome, locked: outcome === 'OUTCOME_UNKNOWN' };
    });
  }

  cancelCreatorWebNotSentLease({ clientId, operationId, revision, providerNotSent, campaignId, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorWebOperationId(operationId) || providerNotSent !== true ||
      (campaignId !== undefined && (typeof campaignId !== 'string' || !CREATOR_WEB_CAMPAIGN_ID.test(campaignId)))) {
      throw new DomainError('INVALID_REQUEST', 'Invalid authoritative no-send cancellation');
    }
    positiveInteger(revision, 'revision');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const state = this.getCreatorWebPolicyState({ clientId });
      const receipt = () => ({ clientId, operationId, status: 'NOT_SENT', acquireCancelled: true,
        locked: this.getCreatorWebPolicyState({ clientId }).locked });
      const previous = this.db.prepare('SELECT * FROM creator_web_not_sent_cancellations WHERE operation_id=?').get(operationId);
      if (previous) {
        if (previous.client_id !== clientId || previous.policy_revision !== revision || previous.campaign_id !== (campaignId ?? null)) {
          throw new DomainError('CREATOR_WEB_CANCELLATION_CONFLICT', 'Creator no-send cancellation cannot be overwritten');
        }
        return receipt();
      }
      const lease = this.db.prepare('SELECT * FROM creator_web_policy_leases WHERE operation_id=?').get(operationId);
      if (!state || (state.writeCampaignId ? campaignId !== state.writeCampaignId : campaignId !== undefined) ||
        (lease && (lease.client_id !== clientId || lease.policy_revision !== revision || creatorLeaseQuarantined(lease) ||
          lease.campaign_id !== (campaignId ?? null) || ![null,'NOT_SENT'].includes(lease.outcome) || at < lease.acquired_at))) {
        throw new DomainError('CREATOR_WEB_CANCELLATION_CONFLICT', 'Creator no-send cancellation evidence conflicts');
      }
      this.db.prepare(`INSERT INTO creator_web_not_sent_cancellations
        (operation_id,client_id,policy_revision,campaign_id,provider_not_sent,created_at) VALUES (?,?,?,?,1,?)`)
        .run(operationId, clientId, revision, campaignId ?? null, at);
      if (lease?.outcome === null) {
        this.db.prepare("UPDATE creator_web_policy_leases SET outcome='NOT_SENT',outcome_at=? WHERE operation_id=? AND client_id=? AND outcome IS NULL")
          .run(at, operationId, clientId);
        this.db.prepare("UPDATE creator_web_auto_line_deliveries SET state='NOT_APPLIED' WHERE operation_id=? AND client_id=? AND state='RESERVED'")
          .run(operationId, clientId);
      }
      this.#insertAudit({ eventType: 'CREATOR_WEB_ACQUIRE_CANCELLED_NOT_SENT', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId, operationId, policyRevision: revision, providerNotSent: true, ...(campaignId ? { campaignId } : {}) } });
      return receipt();
    });
  }

  claimCreatorWebAutoLineDelivery({ clientId, recipientUserId, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorLineRecipient(recipientUserId)) return null;
    const at = requiredIsoTime(now, 'now');
    const oldest = new Date(Date.parse(at) - CREATOR_AUTO_LINE_RETRY_WINDOW_MS).toISOString();
    return this.#transaction(() => {
      this.db.prepare(`UPDATE creator_web_auto_line_deliveries SET state = 'EXPIRED', next_attempt_at = NULL,
        claim_token = NULL, claim_expires_at = NULL
        WHERE client_id = ? AND state = 'PENDING' AND operation_id IN
          (SELECT operation_id FROM creator_web_policy_leases WHERE acquired_at <= ?) AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`)
        .run(clientId, oldest, at);
      const owners = this.listLineApprovers({ clientId: CREATOR_POLICY_DEFAULTS.clientId });
      if (owners.length !== 1 || owners[0].active !== true || owners[0].lineUserId !== recipientUserId) return null;
      const row = this.db.prepare(`SELECT * FROM creator_web_auto_line_deliveries
        WHERE client_id = ? AND recipient_user_id = ? AND state = 'PENDING' AND next_attempt_at <= ?
        AND operation_id IN (SELECT operation_id FROM creator_web_policy_leases WHERE acquired_at > ?) AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
        AND NOT EXISTS(SELECT 1 FROM creator_line_delivery_diagnostics n WHERE n.lane='AUTO_BUDGET_RESULT'
          AND n.item_id=creator_web_auto_line_deliveries.operation_id AND n.quota_hold=1)
        ORDER BY next_attempt_at, verified_at, operation_id LIMIT 1`).get(clientId, recipientUserId, at, oldest, at);
      if (!row) return null;
      const claimToken = randomUUID();
      const origin = this.db.prepare('SELECT acquired_at FROM creator_web_policy_leases WHERE operation_id=?').get(row.operation_id).acquired_at;
      const retryUntil = new Date(Date.parse(origin) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS).toISOString();
      const claimExpiresAt = new Date(Math.min(Date.parse(retryUntil), Date.parse(at) + CREATOR_AUTO_LINE_CLAIM_MS)).toISOString();
      this.db.prepare(`UPDATE creator_web_auto_line_deliveries SET claim_token = ?, claim_expires_at = ?, attempts = attempts + 1
        WHERE operation_id = ?`).run(claimToken, claimExpiresAt, row.operation_id);
      return { operationId: row.operation_id, clientId, recipientUserId, claimToken, claimExpiresAt,
        retryKey: row.retry_key, messageText: row.message_text };
    });
  }

  getCreatorAutoLineResult({ clientId, operationId } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorWebOperationId(operationId)) throw new DomainError('INVALID_REQUEST', 'Invalid Creator operation');
    const row = this.db.prepare('SELECT state FROM creator_web_auto_line_deliveries WHERE operation_id = ? AND client_id = ?')
      .get(operationId, clientId);
    if (row?.state === 'ACCEPTED' || row?.state === 'PENDING') return row.state;
    if (row?.state === 'UNCONFIRMED' || row?.state === 'EXPIRED') return 'UNCONFIRMED';
    return 'UNKNOWN';
  }

  getPpanCreatorAutoLineResult({ operationId } = {}) {
    return this.getCreatorAutoLineResult({ clientId: CREATOR_POLICY_DEFAULTS.clientId, operationId });
  }

  enqueueCreatorCheckFailureAlert({ clientId, alert, recipientUserId, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    const input = parseCreatorCheckFailureAlert(alert, clientId);
    if (!input || !validCreatorLineRecipient(recipientUserId)) throw new DomainError('INVALID_REQUEST', 'Invalid Creator check alert');
    const at = requiredIsoTime(now, 'now');
    const recipientHash = createHash('sha256').update(recipientUserId).digest('hex');
    return this.#transaction(() => {
      const owners = this.listLineApprovers({ clientId: CREATOR_POLICY_DEFAULTS.clientId });
      if (owners.length !== 1 || owners[0].active !== true || owners[0].lineUserId !== recipientUserId) {
        throw new DomainError('CREATOR_WEB_AUTO_LINE_NOT_READY', 'Creator notification recipient is unavailable');
      }
      const previous = this.db.prepare('SELECT * FROM creator_web_check_failure_alerts WHERE incident_id=?').get(input.incidentId);
      if (previous) {
        if (previous.client_id !== clientId || previous.recipient_sha256 !== recipientHash || previous.advertiser_name !== input.advertiserName ||
          previous.tiktok_username !== input.tiktokUsername || previous.failed_checks !== input.failedChecks) {
          throw new DomainError('CREATOR_WEB_CHECK_FAILURE_CONFLICT', 'Creator check incident was already registered');
        }
        return previous.state;
      }
      this.db.prepare(`INSERT INTO creator_web_check_failure_alerts
        (incident_id,client_id,recipient_sha256,advertiser_name,tiktok_username,failed_checks,created_at,retry_key,state,next_attempt_at)
        VALUES (?,?,?,?,?,?,?,?,'PENDING',?)`).run(input.incidentId, clientId, recipientHash, input.advertiserName, input.tiktokUsername,
        input.failedChecks, at, creatorCheckFailureRetryKey(clientId, input.incidentId), at);
      return 'PENDING';
    });
  }

  claimCreatorCheckFailureAlert({ clientId, recipientUserId, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorLineRecipient(recipientUserId)) return null;
    const at = requiredIsoTime(now, 'now');
    const oldest = new Date(Date.parse(at) - CREATOR_AUTO_LINE_RETRY_WINDOW_MS).toISOString();
    const recipientHash = createHash('sha256').update(recipientUserId).digest('hex');
    return this.#transaction(() => {
      this.db.prepare(`UPDATE creator_web_check_failure_alerts SET state='EXPIRED',next_attempt_at=NULL,claim_token=NULL,claim_expires_at=NULL
        WHERE client_id=? AND state='PENDING' AND created_at<=? AND (claim_expires_at IS NULL OR claim_expires_at<=?)`).run(clientId, oldest, at);
      const owners = this.listLineApprovers({ clientId: CREATOR_POLICY_DEFAULTS.clientId });
      if (owners.length !== 1 || owners[0].active !== true || owners[0].lineUserId !== recipientUserId) return null;
      const row = this.db.prepare(`SELECT * FROM creator_web_check_failure_alerts WHERE client_id=? AND recipient_sha256=? AND state='PENDING'
        AND next_attempt_at<=? AND created_at>? AND (claim_expires_at IS NULL OR claim_expires_at<=?)
        AND NOT EXISTS(SELECT 1 FROM creator_line_delivery_diagnostics n WHERE n.lane='AUTO_CHECK_FAILURES'
          AND n.item_id=creator_web_check_failure_alerts.incident_id AND n.quota_hold=1)
        ORDER BY next_attempt_at,created_at,incident_id LIMIT 1`).get(clientId, recipientHash, at, oldest, at);
      if (!row) return null;
      const alert = parseCreatorCheckFailureAlert({ incidentId: row.incident_id, advertiserName: row.advertiser_name,
        tiktokUsername: row.tiktok_username, failedChecks: row.failed_checks }, clientId);
      if (!alert || row.retry_key !== creatorCheckFailureRetryKey(clientId, row.incident_id)) return null;
      const claimToken = randomUUID();
      const claimExpiresAt = new Date(Math.min(Date.parse(row.created_at) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS,
        Date.parse(at) + CREATOR_AUTO_LINE_CLAIM_MS)).toISOString();
      this.db.prepare(`UPDATE creator_web_check_failure_alerts SET claim_token=?,claim_expires_at=?,attempts=attempts+1 WHERE incident_id=?`)
        .run(claimToken, claimExpiresAt, alert.incidentId);
      return { clientId, incidentId: alert.incidentId, claimToken, claimExpiresAt, retryKey: row.retry_key,
        messageText: creatorCheckFailureLineMessage({ clientId, advertiserName: alert.advertiserName }) };
    });
  }

  finishCreatorCheckFailureAlert({ clientId, incidentId, claimToken, result, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!validCreatorCheckFailureIncidentId(incidentId) || !validCreatorWebOperationId(claimToken) ||
      !['ACCEPTED','RETRYABLE','UNCONFIRMED'].includes(result)) throw new DomainError('INVALID_REQUEST', 'Invalid Creator check alert result');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const row = this.db.prepare(`SELECT * FROM creator_web_check_failure_alerts
        WHERE incident_id=? AND client_id=? AND claim_token=? AND state='PENDING'`).get(incidentId, clientId, claimToken);
      if (!row || at < row.created_at) return false;
      const nextAttemptMs = Date.parse(at) + autoLineBackoffMs(row.attempts);
      const retry = result === 'RETRYABLE' && nextAttemptMs < Date.parse(row.created_at) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS;
      const state = retry ? 'PENDING' : result === 'ACCEPTED' ? 'ACCEPTED' : 'UNCONFIRMED';
      this.db.prepare(`UPDATE creator_web_check_failure_alerts SET state=?,next_attempt_at=?,claim_token=NULL,claim_expires_at=NULL
        WHERE incident_id=? AND client_id=? AND claim_token=?`).run(state, retry ? new Date(nextAttemptMs).toISOString() : null, incidentId, clientId, claimToken);
      return state;
    });
  }

  recordCreatorLineDiagnostic({ clientId, lane, itemId, errorCode = null, httpStatus = null, quotaHold = false, accepted = false, now } = {}) {
    assertCreatorWebPolicyClient(clientId);
    if (!['AUTO_BUDGET_RESULT','AUTO_CHECK_FAILURES','PPAN_AUTO_WATCH'].includes(lane) || !validCreatorWebOperationId(itemId) ||
      (errorCode !== null && !isCreatorLineErrorCode(errorCode)) || (httpStatus !== null && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) ||
      typeof accepted !== 'boolean' || typeof quotaHold !== 'boolean' || (quotaHold && errorCode !== 'LINE_MONTHLY_QUOTA') ||
      (accepted && (errorCode !== null || quotaHold))) throw new DomainError('INVALID_REQUEST', 'Invalid safe LINE diagnostic');
    const at = requiredIsoTime(now, 'now');
    this.db.prepare(`INSERT INTO creator_line_delivery_diagnostics
      (lane,item_id,client_id,error_code,http_status,quota_hold,last_attempt_at,last_accepted_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(lane,item_id) DO UPDATE SET error_code=excluded.error_code,http_status=excluded.http_status,quota_hold=excluded.quota_hold,
        last_attempt_at=excluded.last_attempt_at,last_accepted_at=coalesce(excluded.last_accepted_at,creator_line_delivery_diagnostics.last_accepted_at)
      WHERE creator_line_delivery_diagnostics.client_id=excluded.client_id AND creator_line_delivery_diagnostics.last_attempt_at<=excluded.last_attempt_at`)
      .run(lane, itemId, clientId, errorCode, httpStatus, quotaHold ? 1 : 0, at, accepted ? at : null);
  }

  getCreatorLineQuotaHoldAfter() {
    return this.db.prepare(`SELECT max(n.last_attempt_at) AS at FROM creator_line_delivery_diagnostics n WHERE n.quota_hold=1 AND
      ((n.lane='AUTO_BUDGET_RESULT' AND EXISTS(SELECT 1 FROM creator_web_auto_line_deliveries d WHERE d.operation_id=n.item_id AND d.state='PENDING')) OR
       (n.lane='AUTO_CHECK_FAILURES' AND EXISTS(SELECT 1 FROM creator_web_check_failure_alerts d WHERE d.incident_id=n.item_id AND d.state='PENDING')) OR
       (n.lane='PPAN_AUTO_WATCH' AND EXISTS(SELECT 1 FROM creator_ppan_auto_watch_alerts d WHERE d.retry_key=n.item_id AND d.state='PENDING')))`)
      .get().at;
  }

  releaseCreatorLineQuotaHolds({ checkedAt } = {}) {
    const at = requiredIsoTime(checkedAt, 'checkedAt');
    return this.db.prepare('UPDATE creator_line_delivery_diagnostics SET quota_hold=0 WHERE quota_hold=1 AND last_attempt_at<?').run(at).changes;
  }

  getCreatorLineDeliveryStatistics() {
    const states = this.db.prepare(`SELECT client_id,state,count(*) AS n FROM
      (SELECT client_id,state FROM creator_web_auto_line_deliveries UNION ALL SELECT client_id,state FROM creator_web_check_failure_alerts
        UNION ALL SELECT 'punpan_020' AS client_id,state FROM creator_ppan_auto_watch_alerts)
      GROUP BY client_id,state`).all();
    const errors = this.db.prepare(`SELECT client_id,error_code,last_attempt_at FROM creator_line_delivery_diagnostics ORDER BY last_attempt_at DESC,item_id DESC`).all();
    const lastAcceptedAt = this.db.prepare(`SELECT max(at) AS at FROM
      (SELECT max(last_accepted_at) AS at FROM creator_line_delivery_diagnostics UNION ALL
       SELECT max(occurred_at) AS at FROM audit_events WHERE event_type='CREATOR_WEB_AUTO_LINE_DELIVERY'
         AND json_valid(details_json) AND json_extract(details_json,'$.status')='ACCEPTED')`).get().at;
    return { states, errors, lastAcceptedAt };
  }

  recordPpanAutoWatchContact({ armState, sessionId, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    if (!['ACTIVE','INACTIVE'].includes(armState) || (sessionId !== null && !validCreatorWebOperationId(sessionId)) ||
      (armState === 'ACTIVE' && sessionId === null)) throw new DomainError('INVALID_REQUEST', 'Invalid Ppan watchdog status');
    this.db.prepare(`INSERT INTO creator_ppan_auto_watch_contact (id,session_id,arm_state,checked_at)
      VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,arm_state=excluded.arm_state,checked_at=excluded.checked_at
      WHERE creator_ppan_auto_watch_contact.checked_at<excluded.checked_at`).run(sessionId, armState, at);
  }

  getPpanAutoWatchOutage({ now } = {}) {
    const at = requiredIsoTime(now, 'now');
    const row = this.db.prepare(`SELECT session_id,checked_at FROM creator_ppan_auto_watch_contact WHERE id=1 AND arm_state='ACTIVE'`).get();
    if (!row) return null;
    const checked = Date.parse(row.checked_at), age = Date.parse(at) - checked;
    const alert = { kind: 'WATCH_UNAVAILABLE', sessionId: row.session_id, incidentKey: String(checked) };
    return age >= PPAN_AUTO_WATCH_STALE_MS && age <= PPAN_AUTO_WATCH_RECENT_MS && validPpanAutoWatchAlert(alert) ? alert : null;
  }

  claimPpanAutoWatchAlert({ alert, ownerHash, now } = {}) {
    if (!validPpanAutoWatchAlert(alert)) throw new DomainError('INVALID_REQUEST', 'Invalid Ppan watchdog alert');
    const hash = sha256Hash(ownerHash, 'ownerHash'), at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const keys = [alert.sessionId, alert.kind, alert.incidentKey];
      this.db.prepare(`INSERT OR IGNORE INTO creator_ppan_auto_watch_alerts
        (session_id,kind,incident_key,owner_hash,retry_key,state,created_at,next_attempt_at) VALUES (?,?,?,?,?,'PENDING',?,?)`)
        .run(...keys, hash, randomUUID(), at, at);
      const row = this.db.prepare(`SELECT * FROM creator_ppan_auto_watch_alerts WHERE session_id=? AND kind=? AND incident_key=?`).get(...keys);
      if (!row || row.owner_hash !== hash || row.state !== 'PENDING') return null;
      if (Date.parse(at) >= Date.parse(row.created_at) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS) {
        this.db.prepare(`UPDATE creator_ppan_auto_watch_alerts SET state='UNCONFIRMED',next_attempt_at=NULL,claim_token=NULL,claim_expires_at=NULL
          WHERE session_id=? AND kind=? AND incident_key=?`).run(...keys);
        return null;
      }
      if (this.db.prepare("SELECT 1 FROM creator_line_delivery_diagnostics WHERE lane='PPAN_AUTO_WATCH' AND item_id=? AND quota_hold=1").get(row.retry_key)) return null;
      if (row.next_attempt_at > at || (row.claim_expires_at && row.claim_expires_at > at)) return null;
      const claimToken = randomUUID(), expiresAt = new Date(Date.parse(at) + CREATOR_AUTO_LINE_CLAIM_MS).toISOString();
      this.db.prepare(`UPDATE creator_ppan_auto_watch_alerts SET claim_token=?,claim_expires_at=?,attempts=attempts+1
        WHERE session_id=? AND kind=? AND incident_key=?`).run(claimToken, expiresAt, ...keys);
      return { claimToken, expiresAt, retryKey: row.retry_key };
    });
  }

  finishPpanAutoWatchAlert({ alert, claimToken, outcome, now } = {}) {
    if (!validPpanAutoWatchAlert(alert) || !validCreatorWebOperationId(claimToken) || !['ACCEPTED','RETRYABLE','UNCONFIRMED'].includes(outcome)) {
      throw new DomainError('INVALID_REQUEST', 'Invalid Ppan watchdog completion');
    }
    const at = requiredIsoTime(now, 'now'), keys = [alert.sessionId, alert.kind, alert.incidentKey];
    return this.#transaction(() => {
      const row = this.db.prepare(`SELECT created_at,attempts FROM creator_ppan_auto_watch_alerts
        WHERE session_id=? AND kind=? AND incident_key=? AND claim_token=? AND state='PENDING'`).get(...keys, claimToken);
      if (!row || at < row.created_at) return null;
      const retryAt = Date.parse(at) + autoLineBackoffMs(row.attempts);
      const state = outcome === 'RETRYABLE' && retryAt < Date.parse(row.created_at) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS
        ? 'PENDING' : outcome === 'ACCEPTED' ? 'ACCEPTED' : 'UNCONFIRMED';
      this.db.prepare(`UPDATE creator_ppan_auto_watch_alerts SET state=?,next_attempt_at=?,claim_token=NULL,claim_expires_at=NULL
        WHERE session_id=? AND kind=? AND incident_key=? AND claim_token=?`).run(state,
        state === 'PENDING' ? new Date(retryAt).toISOString() : null, ...keys, claimToken);
      this.#insertAudit({ eventType: 'CREATOR_PPAN_AUTO_WATCH_LINE', actorType: 'SYSTEM', occurredAt: at,
        details: { kind: alert.kind, status: state, attempts: row.attempts } });
      return state;
    });
  }

  finishCreatorWebAutoLineDelivery({ operationId, claimToken, result, now } = {}) {
    if (!validCreatorWebOperationId(operationId) || !validCreatorWebOperationId(claimToken) ||
      !['ACCEPTED', 'RETRYABLE', 'UNCONFIRMED'].includes(result)) throw new DomainError('INVALID_REQUEST', 'Invalid auto LINE delivery result');
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const row = this.db.prepare(`SELECT * FROM creator_web_auto_line_deliveries
        WHERE operation_id = ? AND claim_token = ? AND state = 'PENDING'`).get(operationId, claimToken);
      if (!row || at < row.verified_at) return false;
      const nextAttemptMs = Date.parse(at) + autoLineBackoffMs(row.attempts);
      const origin = this.db.prepare('SELECT acquired_at FROM creator_web_policy_leases WHERE operation_id=?').get(operationId).acquired_at;
      const retry = result === 'RETRYABLE' && nextAttemptMs < Date.parse(origin) + CREATOR_AUTO_LINE_RETRY_WINDOW_MS;
      const status = retry ? 'PENDING' : result === 'ACCEPTED' ? 'ACCEPTED' : 'UNCONFIRMED';
      this.db.prepare(`UPDATE creator_web_auto_line_deliveries SET state = ?, next_attempt_at = ?,
        claim_token = NULL, claim_expires_at = NULL WHERE operation_id = ? AND claim_token = ?`)
        .run(status, retry ? new Date(nextAttemptMs).toISOString() : null, operationId, claimToken);
      this.#insertAudit({ eventType: 'CREATOR_WEB_AUTO_LINE_DELIVERY', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId: row.client_id, operationId, status, attempts: row.attempts } });
      return status;
    });
  }

  claimCreatorWebLineNotices({ now, limit = 5 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) throw new DomainError('INVALID_REQUEST', 'Invalid notice limit');
    const at = requiredIsoTime(now, 'now');
    const clientId = CREATOR_POLICY_DEFAULTS.clientId;
    return this.#transaction(() => {
      if (this.listLineApprovers({ clientId }).filter((owner) => owner.active).length !== 1) return [];
      const rows = this.db.prepare(`
        SELECT operation_id, outcome FROM creator_web_line_notices
        WHERE client_id = ? AND claimed_at IS NULL AND created_at <= ?
        ORDER BY created_at, operation_id LIMIT ?
      `).all(clientId, at, limit);
      const mark = this.db.prepare(`
        UPDATE creator_web_line_notices SET claimed_at = ? WHERE operation_id = ? AND claimed_at IS NULL
      `);
      return rows.filter((row) => mark.run(at, row.operation_id).changes === 1)
        .map((row) => ({ operationId: row.operation_id, outcome: row.outcome }));
    });
  }

  reserveCreatorWebDigest({ slot, now } = {}) {
    if (!CREATOR_WEB_DIGEST_SLOTS.has(slot)) throw new DomainError('INVALID_REQUEST', 'Invalid Creator web digest slot');
    const at = requiredIsoTime(now, 'now');
    const clientId = CREATOR_POLICY_DEFAULTS.clientId;
    const localDate = CREATOR_PREVIEW_BANGKOK_DATE.format(new Date(at));
    return this.#transaction(() => {
      if (!this.getCreatorPolicy({ clientId }) || this.listLineApprovers({ clientId }).filter((owner) => owner.active).length !== 1) return false;
      return this.db.prepare(`
        INSERT INTO creator_web_digest_claims (client_id, local_date, slot, claimed_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(client_id, local_date, slot) DO NOTHING
      `).run(clientId, localDate, slot, at).changes === 1;
    });
  }

  /** Persist one attempt before pushing the preview. An ambiguous delivery is not retried. */
  reserveCreatorBudgetPreview({ clientId, key, policyRevision, now, cooldownMs } = {}) {
    assertCreatorPolicyClient(clientId);
    if (typeof key !== 'string' || !CREATOR_PREVIEW_KEY.test(key)) {
      throw new DomainError('INVALID_REQUEST', 'key must be a valid Creator budget preview key');
    }
    positiveInteger(policyRevision, 'policyRevision');
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1_000 || cooldownMs > 24 * 60 * 60_000) {
      throw new DomainError('INVALID_REQUEST', 'cooldownMs must be between one second and one day');
    }
    const at = requiredIsoTime(now, 'now');
    const atMs = Date.parse(at);
    const today = CREATOR_PREVIEW_BANGKOK_DATE.format(new Date(atMs));
    const retainFrom = CREATOR_PREVIEW_BANGKOK_DATE.format(new Date(atMs - CREATOR_PREVIEW_RETENTION_MS));
    const cooldownSince = new Date(atMs - cooldownMs).toISOString();

    return this.#transaction(() => {
      const policy = this.getCreatorPolicy({ clientId });
      if (!policy || policy.revision !== policyRevision || policy.mode !== CREATOR_POLICY_DEFAULTS.mode
        || policy.executionEnabled || at < policy.updatedAt) return false;

      this.db.prepare(`
        DELETE FROM creator_budget_preview_notifications WHERE client_id = ? AND local_date < ?
      `).run(clientId, retainFrom);
      const recent = this.db.prepare(`
        SELECT 1 FROM creator_budget_preview_notifications
        WHERE client_id = ? AND claimed_at > ? LIMIT 1
      `).get(clientId, cooldownSince);
      if (recent) return false;

      const result = this.db.prepare(`
        INSERT INTO creator_budget_preview_notifications
          (client_id, local_date, preview_key, policy_revision, claimed_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(client_id, local_date, preview_key) DO NOTHING
      `).run(clientId, today, key, policyRevision, at);
      return result.changes === 1;
    });
  }

  #mapCreatorCapChange(row) {
    if (!row) return null;
    return Object.freeze({
      nonce: row.nonce, clientId: row.client_id, ownerLineUserId: row.owner_line_user_id,
      sourceEventId: row.source_event_id, baseRevision: row.base_revision, capMinor: row.cap_minor,
      status: row.status, createdAt: row.created_at, expiresAt: row.expires_at,
      resolvedAt: row.resolved_at, appliedRevision: row.applied_revision,
    });
  }

  getCreatorCapChange(nonce) {
    if (typeof nonce !== 'string' || !/^cc_[a-f0-9]{32}$/.test(nonce)) {
      throw new DomainError('CREATOR_CAP_NONCE_INVALID', 'คำขอยืนยันเพดานไม่ถูกต้อง');
    }
    return this.#mapCreatorCapChange(this.db.prepare(`
      SELECT * FROM creator_cap_changes WHERE nonce = ?
    `).get(nonce));
  }

  #requireCreatorPolicyOwner(clientId, ownerLineUserId) {
    assertCreatorPolicyClient(clientId);
    const owner = requiredString(ownerLineUserId, 'ownerLineUserId');
    if (owner.length > 256 || !this.isLineApprover({ clientId, lineUserId: owner })) {
      throw new DomainError('LINE_NOT_AUTHORIZED', 'LINE นี้ไม่มีสิทธิ์ตั้งเพดาน Creator Ppan');
    }
    return owner;
  }

  proposeCreatorCapChange({ clientId, ownerLineUserId, capMinor, sourceEventId, now } = {}) {
    assertCreatorPolicyClient(clientId);
    assertCreatorCapMinor(capMinor);
    this.#requireCreatorPolicyOwner(clientId, ownerLineUserId);
    const eventId = requiredString(sourceEventId, 'sourceEventId');
    if (eventId.length > 256) throw new DomainError('INVALID_REQUEST', 'sourceEventId is too long');
    const at = requiredIsoTime(now, 'now');
    this.ensureCreatorPolicy({ clientId, now: at });
    return this.#transaction(() => {
      const owner = this.#requireCreatorPolicyOwner(clientId, ownerLineUserId);
      const existing = this.#mapCreatorCapChange(this.db.prepare(`
        SELECT * FROM creator_cap_changes WHERE source_event_id = ?
      `).get(eventId));
      if (existing) {
        if (existing.clientId !== clientId || existing.ownerLineUserId !== owner || existing.capMinor !== capMinor) {
          throw new DomainError('CREATOR_CAP_EVENT_CONFLICT', 'คำสั่งเพดานซ้ำมีรายละเอียดไม่ตรงกัน');
        }
        return { status: `ALREADY_${existing.status}`, policy: this.getCreatorPolicy({ clientId }), change: existing };
      }
      const policy = this.getCreatorPolicy({ clientId });
      const nonce = creatorCapChangeNonce({ clientId, ownerLineUserId: owner, sourceEventId: eventId });
      const expiresAt = new Date(Date.parse(at) + CREATOR_CAP_TTL_MS).toISOString();
      this.db.prepare(`
        UPDATE creator_cap_changes SET status = 'CANCELLED', resolved_at = ?
        WHERE client_id = ? AND owner_line_user_id = ? AND status = 'PENDING'
      `).run(at, clientId, owner);
      this.db.prepare(`
        INSERT INTO creator_cap_changes
          (nonce, client_id, owner_line_user_id, source_event_id, base_revision, cap_minor,
           status, created_at, expires_at, resolved_at, applied_revision)
        VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, NULL, NULL)
      `).run(nonce, clientId, owner, eventId, policy.revision, capMinor, at, expiresAt);
      this.#insertAudit({
        eventType: 'CREATOR_CAP_PROPOSED', actorType: 'LINE_USER', actorId: owner, occurredAt: at,
        details: { clientId, baseRevision: policy.revision, capMinor, expiresAt },
      });
      return { status: 'PENDING', policy, change: this.getCreatorCapChange(nonce) };
    });
  }

  confirmCreatorCapChange({ nonce, ownerLineUserId, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const change = this.getCreatorCapChange(nonce);
      if (!change) throw new DomainError('CREATOR_CAP_NOT_FOUND', 'ไม่พบคำขอยืนยันเพดาน');
      const owner = this.#requireCreatorPolicyOwner(change.clientId, ownerLineUserId);
      if (change.ownerLineUserId !== owner) throw new DomainError('LINE_NOT_AUTHORIZED', 'คำขอเพดานนี้เป็นของ LINE อื่น');
      const policy = this.getCreatorPolicy({ clientId: change.clientId });
      if (change.status === 'CONFIRMED') return { status: 'ALREADY_CONFIRMED', policy, change };
      if (change.status === 'CANCELLED') throw new DomainError('CREATOR_CAP_CANCELLED', 'คำขอเพดานถูกยกเลิกหรือแทนที่แล้ว');
      if (Date.parse(at) >= Date.parse(change.expiresAt)) throw new DomainError('CREATOR_CAP_EXPIRED', 'คำขอยืนยันเพดานหมดอายุ กรุณาส่งคำสั่งใหม่');
      if (Date.parse(at) < Date.parse(change.createdAt)) throw new DomainError('CREATOR_CAP_TIME_INVALID', 'เวลายืนยันเพดานไม่ถูกต้อง');
      if (policy.revision !== change.baseRevision) throw new DomainError('CREATOR_POLICY_CHANGED', 'เพดานถูกเปลี่ยนแล้ว กรุณาส่งคำสั่งใหม่');
      if (this.getCreatorBudgetTestLock({ clientId: change.clientId }) || this.#getHeldCreatorWebLease(change.clientId)) {
        throw new DomainError('CREATOR_BUDGET_TEST_IN_FLIGHT', 'กำลังตรวจผลการปรับงบ Ppan กรุณารอผลยืนยันก่อนเปลี่ยนเพดาน เพื่อป้องกันงบเกิน');
      }
      const result = this.db.prepare(`
        UPDATE creator_auto_policies
        SET revision = revision + 1, campaign_cap_minor = ?, client_day_cap_minor = ?, updated_at = ?
        WHERE client_id = ? AND revision = ?
      `).run(change.capMinor, change.capMinor, at, change.clientId, change.baseRevision);
      if (result.changes !== 1) throw new DomainError('CREATOR_POLICY_CHANGED', 'เพดานถูกเปลี่ยนระหว่างยืนยัน กรุณาส่งคำสั่งใหม่');
      this.db.prepare(`
        UPDATE creator_cap_changes
        SET status = 'CONFIRMED', resolved_at = ?, applied_revision = ?
        WHERE nonce = ? AND status = 'PENDING'
      `).run(at, change.baseRevision + 1, nonce);
      this.#insertAudit({
        eventType: 'CREATOR_CAP_CONFIRMED', actorType: 'LINE_USER', actorId: owner, occurredAt: at,
        details: { clientId: change.clientId, previousCapMinor: policy.capMinor, capMinor: change.capMinor, revision: change.baseRevision + 1, executionEnabled: policy.executionEnabled },
      });
      return { status: 'CONFIRMED', policy: this.getCreatorPolicy({ clientId: change.clientId }), change: this.getCreatorCapChange(nonce) };
    });
  }

  cancelCreatorCapChange({ nonce, ownerLineUserId, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const change = this.getCreatorCapChange(nonce);
      if (!change) throw new DomainError('CREATOR_CAP_NOT_FOUND', 'ไม่พบคำขอยืนยันเพดาน');
      const owner = this.#requireCreatorPolicyOwner(change.clientId, ownerLineUserId);
      if (change.ownerLineUserId !== owner) throw new DomainError('LINE_NOT_AUTHORIZED', 'คำขอเพดานนี้เป็นของ LINE อื่น');
      const policy = this.getCreatorPolicy({ clientId: change.clientId });
      if (change.status === 'CONFIRMED') return { status: 'ALREADY_CONFIRMED', policy, change };
      if (change.status === 'CANCELLED') return { status: 'ALREADY_CANCELLED', policy, change };
      this.db.prepare(`
        UPDATE creator_cap_changes SET status = 'CANCELLED', resolved_at = ? WHERE nonce = ? AND status = 'PENDING'
      `).run(at, nonce);
      this.#insertAudit({
        eventType: 'CREATOR_CAP_CANCELLED', actorType: 'LINE_USER', actorId: owner, occurredAt: at,
        details: { clientId: change.clientId, capMinor: change.capMinor, baseRevision: change.baseRevision },
      });
      return { status: 'CANCELLED', policy, change: this.getCreatorCapChange(nonce) };
    });
  }

  #mapCreatorBudgetTest(row) {
    if (!row) return null;
    return Object.freeze({
      permitId: row.permit_id, clientId: row.client_id, localDate: row.local_date,
      permitDigest: row.permit_digest, ownerLineUserId: row.owner_line_user_id,
      state: row.state, lockHeld: row.lock_held === 1, apiStatus: row.api_status,
      response: parseJson(row.response_json), dispatchCount: row.dispatch_count,
      createdAt: row.created_at, updatedAt: row.updated_at, dispatchedAt: row.dispatched_at,
    });
  }

  getCreatorBudgetTest(permitId) {
    const id = requiredString(permitId, 'permitId');
    return this.#mapCreatorBudgetTest(this.db.prepare('SELECT * FROM creator_budget_tests WHERE permit_id = ?').get(id));
  }

  getCreatorBudgetTestLock({ clientId = CREATOR_POLICY_DEFAULTS.clientId } = {}) {
    assertCreatorPolicyClient(clientId);
    return this.#mapCreatorBudgetTest(this.db.prepare('SELECT * FROM creator_budget_tests WHERE client_id = ? AND lock_held = 1').get(clientId));
  }

  #checkCreatorBudgetTestIdentity(permit, permitDigest) {
    assertCreatorPolicyClient(permit?.clientId);
    const id = requiredString(permit.permitId, 'permitId');
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(id)) throw new DomainError('CREATOR_BUDGET_TEST_PERMIT_INVALID', 'รหัสอนุญาตทดสอบไม่ถูกต้อง');
    sha256Hash(permitDigest, 'permitDigest');
    const existing = this.getCreatorBudgetTest(id);
    if (existing && existing.permitDigest !== permitDigest) throw new DomainError('CREATOR_BUDGET_TEST_PERMIT_CONFLICT', 'รายละเอียดการอนุญาตทดสอบเปลี่ยน ต้องตรวจยืนยันใหม่');
    const day = this.db.prepare('SELECT permit_id FROM creator_budget_tests WHERE client_id = ? AND local_date = ?').get(permit.clientId, permit.localDate);
    if (day && day.permit_id !== id) throw new DomainError('CREATOR_BUDGET_TEST_DAY_CONFLICT', 'Ppan มีรายการทดสอบของวันนี้แล้ว ต้องตรวจผลเดิมก่อน');
    return existing;
  }

  beginCreatorBudgetTest({ permit, permitDigest, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const existing = this.#checkCreatorBudgetTestIdentity(permit, permitDigest);
      if (existing && existing.state !== 'WAITING') return { dispatch: false, record: existing };
      const policy = this.getCreatorPolicy({ clientId: permit.clientId });
      if (!policy || policy.revision !== permit.policyRevision || policy.mode !== 'AUTO_PENDING_TEST'
        || policy.executionEnabled !== false || policy.timezone !== 'Asia/Bangkok'
        || policy.thresholdBps !== 8000 || policy.increaseBps !== 2000
        || policy.campaignCapMinor !== permit.capMinor || policy.clientDailyCapMinor !== permit.capMinor) {
        throw new DomainError('CREATOR_BUDGET_TEST_POLICY_CHANGED', 'การตั้งค่า Ppan เปลี่ยนแล้ว ต้องยืนยันรอบทดสอบใหม่ก่อน');
      }
      if (permit.campaignId !== '1881130110195874' || permit.expectedBudgetMinor !== 300000
        || permit.targetBudgetMinor !== 360000 || permit.capMinor !== 1000000
        || permit.nativeAutoBudgetVerifiedOff !== true || permit.exclusiveWriterConfirmed !== true) {
        throw new DomainError('CREATOR_BUDGET_TEST_PERMIT_INVALID', 'ขอบเขตการทดสอบ Ppan ไม่ตรงกับที่อนุญาต');
      }
      const currentDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
      if (currentDate !== permit.localDate || !(Date.parse(at) >= Date.parse(permit.notBefore) && Date.parse(at) < Date.parse(permit.expiresAt))) {
        throw new DomainError('CREATOR_BUDGET_TEST_OUTSIDE_WINDOW', 'อยู่นอกช่วงเวลาทดสอบที่ยืนยันไว้');
      }
      const owners = this.listLineApprovers({ clientId: permit.clientId }).filter(owner => owner.active);
      if (owners.length !== 1 || (existing && owners[0].lineUserId !== existing.ownerLineUserId)) {
        throw new DomainError('CREATOR_BUDGET_TEST_OWNER_UNVERIFIED', 'ต้องมีผู้อนุมัติ LINE ของ Ppan เพียงคนเดียวที่ตรวจยืนยันแล้ว');
      }
      if (this.getCreatorBudgetTestLock({ clientId: permit.clientId }) || this.#getHeldCreatorWebLease(permit.clientId)) {
        throw new DomainError('CREATOR_BUDGET_TEST_IN_FLIGHT', 'Ppan ยังมีรายการปรับงบที่รอยืนยันผล');
      }
      if (!existing) this.db.prepare(`
        INSERT INTO creator_budget_tests
          (permit_id, client_id, local_date, permit_digest, owner_line_user_id, state, lock_held, dispatch_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'WAITING', 0, 0, ?, ?)
      `).run(permit.permitId, permit.clientId, permit.localDate, permitDigest, owners[0].lineUserId, at, at);
      this.db.prepare(`
        UPDATE creator_budget_tests SET state = 'SENDING', lock_held = 1, api_status = NULL,
          response_json = NULL, dispatch_count = dispatch_count + 1, dispatched_at = ?, updated_at = ?
        WHERE permit_id = ? AND state = 'WAITING' AND lock_held = 0
      `).run(at, at, permit.permitId);
      this.#insertAudit({ eventType: 'CREATOR_BUDGET_TEST_DISPATCH_CLAIMED', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId: permit.clientId, permitId: permit.permitId, policyRevision: permit.policyRevision } });
      return { dispatch: true, record: this.getCreatorBudgetTest(permit.permitId) };
    });
  }

  recordCreatorBudgetTestResponse({ permitId, response, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const existing = this.getCreatorBudgetTest(permitId);
      if (!existing) throw new DomainError('CREATOR_BUDGET_TEST_NOT_FOUND', 'ไม่พบรายการทดสอบงบ');
      if (existing.state === 'TERMINAL') return existing;
      let state = 'UNKNOWN';
      let lockHeld = 1;
      if (response?.lockSafeToRelease === true) {
        const noWrite = response.postCount === 0 && response.writeAttempted === false;
        if (response.status === 'WAIT' && noWrite) { state = 'WAITING'; lockHeld = 0; }
        if (response.status === 'REJECTED' && noWrite) { state = 'TERMINAL'; lockHeld = 0; }
        if (response.status === 'SUCCEEDED' && response.postCount === 1 && response.providerAccepted === true
          && response.writeAttempted === true && response.observedBudgetMinor === 360000) { state = 'TERMINAL'; lockHeld = 0; }
        if (response.status === 'FAILED_REJECTED' && response.postCount === 1 && response.providerAccepted === false
          && response.writeAttempted === true) { state = 'TERMINAL'; lockHeld = 0; }
        if (response.status === 'FAILED_NOT_SENT' && response.postCount === 1 && response.providerAccepted === false
          && response.writeAttempted === false) { state = 'TERMINAL'; lockHeld = 0; }
      }
      this.db.prepare(`
        UPDATE creator_budget_tests SET state = ?, lock_held = ?, api_status = ?, response_json = ?, updated_at = ? WHERE permit_id = ?
      `).run(state, lockHeld, response?.status ?? 'OUTCOME_UNKNOWN', json(response, 'response'), at, permitId);
      this.#insertAudit({ eventType: 'CREATOR_BUDGET_TEST_RESULT_RECORDED', actorType: 'SYSTEM', occurredAt: at,
        details: { clientId: existing.clientId, permitId, status: response?.status ?? 'OUTCOME_UNKNOWN', lockHeld: lockHeld === 1 } });
      return this.getCreatorBudgetTest(permitId);
    });
  }

  claimCreatorBudgetTestNotification({ permitId, status, now } = {}) {
    const at = requiredIsoTime(now, 'now');
    return this.#transaction(() => {
      const record = this.getCreatorBudgetTest(permitId);
      if (!record || !this.isLineApprover({ clientId: record.clientId, lineUserId: record.ownerLineUserId })) return null;
      const normalizedStatus = requiredString(status, 'status');
      // Claim before delivery: a crash/uncertain send never produces a duplicate owner alert.
      const result = this.db.prepare('INSERT INTO creator_budget_test_notifications (permit_id, status, claimed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(permitId, normalizedStatus, at);
      return result.changes === 1 ? { clientId: record.clientId, ownerLineUserId: record.ownerLineUserId } : null;
    });
  }

  appendAuditEvent(input) {
    const sequence = this.#insertAudit(input);
    return this.getAuditEvent(sequence);
  }

  getAuditEvent(sequence) {
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new DomainError('INVALID_REQUEST', 'sequence must be a positive integer');
    }
    const row = this.db.prepare(`
      SELECT sequence, request_id, event_type, actor_type, actor_id, occurred_at, details_json
      FROM audit_events WHERE sequence = ?
    `).get(sequence);
    return row ? this.#mapAudit(row) : null;
  }

  #mapAudit(row) {
    return Object.freeze({
      sequence: row.sequence,
      requestId: row.request_id,
      eventType: row.event_type,
      actorType: row.actor_type,
      actorId: row.actor_id,
      occurredAt: row.occurred_at,
      details: parseJson(row.details_json),
    });
  }

  listAuditEvents({ requestId, eventType, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new DomainError('INVALID_REQUEST', 'limit must be an integer between 1 and 1000');
    }
    const clauses = [];
    const parameters = [];
    if (requestId !== undefined) {
      clauses.push('request_id = ?');
      parameters.push(requiredString(requestId, 'requestId'));
    }
    if (eventType !== undefined) {
      clauses.push('event_type = ?');
      parameters.push(requiredString(eventType, 'eventType'));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`
      SELECT sequence, request_id, event_type, actor_type, actor_id, occurred_at, details_json
      FROM audit_events
      ${where}
      ORDER BY sequence ASC
      LIMIT ?
    `).all(...parameters, limit).map((row) => this.#mapAudit(row));
  }
}

export default SqliteStore;
