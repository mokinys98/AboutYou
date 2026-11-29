#!/usr/bin/env bash
set -Eeuo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root" >&2
  exit 2
fi

config_file="${ABOUTYOU_MONITOR_CONFIG:-/etc/aboutyou-monitor/monitor.env}"
state_dir="${ABOUTYOU_MONITOR_STATE_DIR:-/var/lib/aboutyou-monitor}"
state_file="$state_dir/last-status"

if [ -f "$config_file" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$config_file"
  set +a
fi

DISK_MAX_PERCENT="${DISK_MAX_PERCENT:-80}"
BACKUP_MAX_AGE_SECONDS="${BACKUP_MAX_AGE_SECONDS:-129600}"
READ_MODEL_PENDING_MAX_AGE_SECONDS="${READ_MODEL_PENDING_MAX_AGE_SECONDS:-900}"
SUPABASE_HEALTH_URL="${SUPABASE_HEALTH_URL:-https://supabase-staging.rinkissaupigiausia.online/auth/v1/.well-known/jwks.json}"
PRODUCTION_API_HEALTH_URL="${PRODUCTION_API_HEALTH_URL:-https://aboutyou-private-catalog-api.aurimas-zvirb.workers.dev/health}"
SMTP_CONFIG_FILE="${SMTP_CONFIG_FILE:-/srv/supabase/docker/.env}"
ALERT_EMAIL_SUBJECT_PREFIX="${ALERT_EMAIL_SUBJECT_PREFIX:-AboutYou VPS monitor}"

env_file_value() {
  local key="$1"
  local file="$2"
  [ -r "$file" ] || return 0
  awk -F= -v wanted="$key" '$1 == wanted {
    value = substr($0, index($0, "=") + 1)
    sub(/^[[:space:]]+/, "", value)
    sub(/[[:space:]]+$/, "", value)
    if (value ~ /^".*"$/ || value ~ /^\047.*\047$/) value = substr(value, 2, length(value) - 2)
    print value
    exit
  }' "$file"
}

SMTP_HOST="${SMTP_HOST:-$(env_file_value SMTP_HOST "$SMTP_CONFIG_FILE")}"
SMTP_PORT="${SMTP_PORT:-$(env_file_value SMTP_PORT "$SMTP_CONFIG_FILE")}"
SMTP_USER="${SMTP_USER:-$(env_file_value SMTP_USER "$SMTP_CONFIG_FILE")}"
SMTP_PASSWORD="${SMTP_PASSWORD:-$(env_file_value SMTP_PASS "$SMTP_CONFIG_FILE")}"
SMTP_FROM="${SMTP_FROM:-$(env_file_value SMTP_ADMIN_EMAIL "$SMTP_CONFIG_FILE")}"
SMTP_SENDER_NAME="${SMTP_SENDER_NAME:-$(env_file_value SMTP_SENDER_NAME "$SMTP_CONFIG_FILE")}"
SMTP_PORT="${SMTP_PORT:-587}"

install -d -m 0700 "$state_dir"

declare -a failures=()
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures+=("$1"); }
info() { printf 'INFO %s\n' "$1"; }

http_check() {
  local name="$1"
  local url="$2"
  local expected_pattern="$3"
  local body code
  body="$(mktemp)"
  code="$(curl -sS --max-time 20 -o "$body" -w '%{http_code}' "$url" || true)"
  if [ "$code" = "200" ] && grep -q "$expected_pattern" "$body"; then
    pass "$name HTTP 200"
  else
    fail "$name unhealthy HTTP ${code:-request-failed}"
  fi
  rm -f -- "$body"
}

send_alert_email() {
  local message="$1"
  local recipients body netrc scheme subject to_name failed_count=0
  local -a tls_args=()
  if [ -z "$SMTP_HOST" ] || [ -z "$SMTP_USER" ] || [ -z "$SMTP_PASSWORD" ] || [ -z "$SMTP_FROM" ]; then
    printf 'WARN SMTP alert delivery not configured\n' >&2
    return 0
  fi
  recipients="$("${psql_cmd[@]}" -c "select email from public.team_members where role = 'admin' and active and position('@' in email) > 1 order by email;" 2>/dev/null || true)"
  if [ -z "$recipients" ]; then
    printf 'WARN no active admin recipients for SMTP alert\n' >&2
    return 0
  fi
  body="$(mktemp)"
  netrc="$(mktemp)"
  chmod 600 "$netrc"
  if [[ "$message" == *RECOVERED* ]]; then subject="$ALERT_EMAIL_SUBJECT_PREFIX RECOVERED"; else subject="$ALERT_EMAIL_SUBJECT_PREFIX FAILED"; fi
  if [ "$SMTP_PORT" = "465" ]; then scheme="smtps"; else scheme="smtp"; tls_args+=(--ssl-reqd); fi
  printf 'machine %s login %s password %s\n' "$SMTP_HOST" "$SMTP_USER" "$SMTP_PASSWORD" > "$netrc"
  {
    if [ -n "$SMTP_SENDER_NAME" ]; then printf 'From: %s <%s>\r\n' "$SMTP_SENDER_NAME" "$SMTP_FROM"; else printf 'From: %s\r\n' "$SMTP_FROM"; fi
    printf 'To: undisclosed-recipients:;\r\nSubject: %s\r\nDate: %s\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n%s\r\n' "$subject" "$(date -R)" "$message"
  } > "$body"
  while IFS= read -r to_name; do
    [ -n "$to_name" ] || continue
    if ! curl -fsS --max-time 30 "${tls_args[@]}" --url "${scheme}://${SMTP_HOST}:${SMTP_PORT}" \
      --netrc-file "$netrc" --mail-from "$SMTP_FROM" --mail-rcpt "$to_name" --upload-file "$body" >/dev/null; then
      failed_count=$((failed_count + 1))
    fi
  done <<< "$recipients"
  rm -f -- "$body" "$netrc"
  if [ "$failed_count" -gt 0 ]; then printf 'WARN SMTP alert delivery failed for %s recipient(s)\n' "$failed_count" >&2; fi
}

info "host=$(hostname) at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

disk_percent="$(df -P / | awk 'NR == 2 {gsub(/%/, "", $5); print $5}')"
if [[ "$disk_percent" =~ ^[0-9]+$ ]] && [ "$disk_percent" -lt "$DISK_MAX_PERCENT" ]; then
  pass "root disk ${disk_percent}% below ${DISK_MAX_PERCENT}%"
else
  fail "root disk ${disk_percent:-unknown}% threshold ${DISK_MAX_PERCENT}%"
fi

for service in docker cloudflared; do
  if systemctl is-active --quiet "$service"; then pass "$service active"; else fail "$service inactive"; fi
done

containers=(
  supabase-db supabase-studio supabase-kong supabase-auth supabase-meta
  supabase-rest supabase-storage supabase-edge-functions supabase-imgproxy
  supabase-pooler realtime-dev.supabase-realtime
)
backup_active=0
if systemctl is-active --quiet aboutyou-supabase-backup.service; then backup_active=1; fi
for container in "${containers[@]}"; do
  state="$(docker inspect --format '{{if .State}}{{.State.Paused}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}{{else}}false|missing{{end}}' "$container" 2>/dev/null || true)"
  paused="${state%%|*}"
  health="${state#*|}"
  if [ "$container" = "supabase-storage" ] && [ "$paused" = "true" ] && [ "$backup_active" -eq 1 ]; then
    pass "$container paused during active backup"
  elif [ "$health" = "healthy" ] || [ "$health" = "running" ]; then
    pass "$container $health"
  else
    fail "$container ${state:-missing}"
  fi
done

http_check "Supabase JWKS" "$SUPABASE_HEALTH_URL" '"keys"'
http_check "Production API" "$PRODUCTION_API_HEALTH_URL" '"ok"[[:space:]]*:[[:space:]]*true'
if systemctl is-active --quiet aboutyou-supabase-backup.timer; then
  pass "backup timer active"
else
  fail "backup timer inactive"
fi

backup_result="$(systemctl show aboutyou-supabase-backup.service -p Result --value 2>/dev/null || true)"
if [ "$backup_result" = "success" ]; then
  pass "latest backup service result success"
else
  fail "latest backup service result ${backup_result:-unknown}"
fi

latest_backup_epoch="$(find /srv/supabase/backups/encrypted -maxdepth 1 -type f -name 'aboutyou-supabase-*.tar.age' -printf '%T@\n' 2>/dev/null | sort -nr | head -n 1 || true)"
if [ -n "$latest_backup_epoch" ]; then
  latest_backup_epoch="${latest_backup_epoch%%.*}"
  backup_age=$(( $(date +%s) - latest_backup_epoch ))
  info "backup_age_seconds=$backup_age"
  if [ "$backup_age" -le "$BACKUP_MAX_AGE_SECONDS" ]; then
    pass "backup age within ${BACKUP_MAX_AGE_SECONDS}s"
  else
    fail "backup age ${backup_age}s exceeds ${BACKUP_MAX_AGE_SECONDS}s"
  fi
else
  fail "no local encrypted automatic backup"
fi

psql_cmd=(docker exec supabase-db psql -v ON_ERROR_STOP=1 -At -U postgres -d postgres)

export_catalog_metrics() {
  local metrics_dir="$state_dir/metrics"
  local metrics_file="$metrics_dir/aboutyou-catalog.prom"
  local metrics_tmp=""
  local metrics_sql
  local metrics_output

  if ! install -d -m 0755 "$metrics_dir" 2>/dev/null; then
    printf 'WARN catalog metrics export could not prepare metrics directory\n' >&2
    return 0
  fi

  metrics_sql="$(cat <<'SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout = '4s';
WITH params AS (
  SELECT statement_timestamp() AS observed_at
), metrics AS (
  SELECT
    floor(extract(epoch FROM params.observed_at))::bigint::text AS metrics_timestamp_seconds,
    coalesce((
      SELECT floor(extract(epoch FROM max(task.updated_at)))::bigint
      FROM public.catalog_collection_tasks task
    ), 0)::text AS collection_last_progress_timestamp_seconds,
    (
      SELECT count(*)::bigint
      FROM public.sync_targets target
      WHERE target.enabled
    )::text AS targets_enabled,
    (
      SELECT count(*)::bigint
      FROM public.sync_targets target
      WHERE target.enabled
        AND target.last_success_at >= params.observed_at - interval '7 days'
    )::text AS targets_full_success_7d,
    (
      SELECT count(DISTINCT task.id)::bigint
      FROM public.catalog_collection_tasks task
      WHERE task.updated_at >= params.observed_at - interval '1 hour'
        AND position('statement timeout' IN lower(coalesce(task.last_error, ''))) > 0
    )::text AS collection_task_timeouts_1h,
    greatest(state.requested_version - state.completed_version, 0)::text AS refresh_pending_versions,
    (
      SELECT count(*)::bigint
      FROM public.catalog_refresh_runs run
      WHERE run.outcome = 'failed'
        AND run.completed_at >= params.observed_at - interval '30 minutes'
    )::text AS refresh_failures_30m,
    coalesce((
      SELECT round(max(run.duration_ms)::numeric / 1000, 3)
      FROM public.catalog_refresh_runs run
      WHERE run.outcome = 'refreshed'
        AND run.completed_at >= params.observed_at - interval '30 minutes'
    ), 0)::text AS refresh_max_duration_seconds_30m,
    pg_relation_size('public.catalog_items_read'::regclass)::bigint::text AS items_read_heap_bytes
  FROM params
  CROSS JOIN public.catalog_read_model_refresh_state state
  WHERE state.singleton
)
SELECT exported.metric_name || ' ' || exported.metric_value
FROM metrics
CROSS JOIN LATERAL (VALUES
  ('aboutyou_catalog_metrics_timestamp_seconds', metrics.metrics_timestamp_seconds),
  ('aboutyou_catalog_collection_last_progress_timestamp_seconds', metrics.collection_last_progress_timestamp_seconds),
  ('aboutyou_catalog_targets_enabled', metrics.targets_enabled),
  ('aboutyou_catalog_targets_full_success_7d', metrics.targets_full_success_7d),
  ('aboutyou_catalog_collection_task_timeouts_1h', metrics.collection_task_timeouts_1h),
  ('aboutyou_catalog_refresh_pending_versions', metrics.refresh_pending_versions),
  ('aboutyou_catalog_refresh_failures_30m', metrics.refresh_failures_30m),
  ('aboutyou_catalog_refresh_max_duration_seconds_30m', metrics.refresh_max_duration_seconds_30m),
  ('aboutyou_catalog_items_read_heap_bytes', metrics.items_read_heap_bytes)
) AS exported(metric_name, metric_value)
ORDER BY exported.metric_name;
ROLLBACK;
SQL
)"
  if ! metrics_output="$("${psql_cmd[@]}" -q -c "$metrics_sql" 2>/dev/null)"; then
    printf 'WARN catalog metrics export query failed; preserving previous metrics file\n' >&2
    return 0
  fi

  if ! printf '%s\n' "$metrics_output" | awk '
    BEGIN {
      expected["aboutyou_catalog_metrics_timestamp_seconds"] = 1
      expected["aboutyou_catalog_collection_last_progress_timestamp_seconds"] = 1
      expected["aboutyou_catalog_targets_enabled"] = 1
      expected["aboutyou_catalog_targets_full_success_7d"] = 1
      expected["aboutyou_catalog_collection_task_timeouts_1h"] = 1
      expected["aboutyou_catalog_refresh_pending_versions"] = 1
      expected["aboutyou_catalog_refresh_failures_30m"] = 1
      expected["aboutyou_catalog_refresh_max_duration_seconds_30m"] = 1
      expected["aboutyou_catalog_items_read_heap_bytes"] = 1
    }
    NF != 2 || !($1 in expected) || $2 !~ /^[0-9]+([.][0-9]+)?$/ || ++seen[$1] != 1 { bad = 1 }
    END {
      if (NR != 9 || bad) exit 1
      for (name in expected) if (!seen[name]) exit 1
    }
  '; then
    printf 'WARN catalog metrics export returned invalid output; preserving previous metrics file\n' >&2
    return 0
  fi

  if ! metrics_tmp="$(mktemp "$metrics_dir/.aboutyou-catalog.prom.XXXXXX" 2>/dev/null)"; then
    printf 'WARN catalog metrics export could not create a temporary file; preserving previous metrics file\n' >&2
    return 0
  fi
  if ! printf '%s\n' "$metrics_output" > "$metrics_tmp"; then
    rm -f -- "$metrics_tmp" 2>/dev/null || true
    printf 'WARN catalog metrics export could not write a temporary file; preserving previous metrics file\n' >&2
    return 0
  fi
  if ! chmod 0644 "$metrics_tmp" 2>/dev/null; then
    rm -f -- "$metrics_tmp" 2>/dev/null || true
    printf 'WARN catalog metrics export could not set file permissions; preserving previous metrics file\n' >&2
    return 0
  fi
  if ! mv -f -- "$metrics_tmp" "$metrics_file" 2>/dev/null; then
    rm -f -- "$metrics_tmp" 2>/dev/null || true
    printf 'WARN catalog metrics export could not replace metrics file; preserving previous metrics file\n' >&2
    return 0
  fi
}

export_catalog_metrics

refresh="$("${psql_cmd[@]}" -c "select requested_version||'|'||completed_version||'|'||last_status||'|'||replace(coalesce(last_error,''),'|','/')||'|'||coalesce(extract(epoch from (now() - requested_at))::bigint,-1) from public.catalog_read_model_refresh_state;" 2>/dev/null || true)"
info "refresh_state=${refresh:-missing}"
# A new request can arrive while a rebuild runs, leaving a fresh dirty version
# with last_status=refreshed until the next cron pass.
if printf '%s' "$refresh" | awk -F'|' -v max_age="$READ_MODEL_PENDING_MAX_AGE_SECONDS" '
  NF >= 5 && $1 == $2 && ($3 == "refreshed" || $3 == "clean") && $4 == "" {ok=1}
  NF >= 5 && $1 != $2 && ($3 == "pending" || $3 == "refreshed") && $4 == "" && $5 >= 0 && $5 <= max_age {ok=1}
  END {exit !ok}'; then
  pass "read model refresh current"
else
  fail "read model refresh stale or failed (pending grace ${READ_MODEL_PENDING_MAX_AGE_SECONDS}s)"
fi

cron_count="$("${psql_cmd[@]}" -c "select count(*) from cron.job where active and jobname like 'catalog-read-model-refresh%';" 2>/dev/null || true)"
if [ "$cron_count" = "2" ]; then pass "two refresh cron jobs active"; else fail "refresh cron count ${cron_count:-unknown}"; fi

cron_failures="$("${psql_cmd[@]}" -c "select count(*) from cron.job_run_details where status = 'failed' and start_time >= now() - interval '30 minutes' and jobid in (select jobid from cron.job where jobname like 'catalog-read-model-refresh%');" 2>/dev/null || true)"
if [ "$cron_failures" = "0" ]; then pass "no refresh cron failures in 30m"; else fail "refresh cron failures in 30m ${cron_failures:-unknown}"; fi

previous_status="$(cat "$state_file" 2>/dev/null || true)"
if [ "${#failures[@]}" -gt 0 ]; then
  printf 'failed\n' > "$state_file"
  summary="AboutYou VPS monitor FAILED on $(hostname): $(IFS='; '; echo "${failures[*]}")"
  printf '%s\n' "$summary" >&2
  if [ "$previous_status" != "failed" ]; then send_alert_email "$summary"; fi
  exit 1
fi

printf 'ok\n' > "$state_file"
if [ "$previous_status" = "failed" ]; then
  send_alert_email "AboutYou VPS monitor RECOVERED on $(hostname)"
fi
printf 'SUMMARY all monitoring checks passed\n'
