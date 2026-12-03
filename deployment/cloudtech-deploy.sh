#!/usr/bin/env bash
# =============================================================================
# CLOUD TECHNOLOGIES — PRODUCTION DEPLOYMENT HELPER SCRIPT
# Path: /usr/local/bin/cloudtech-deploy.sh
# Ownership: root:root | Permissions: 750
# Architecture: Mirrors SK RELAX restricted helper model on Hostinger KVM 2 VPS
#
# Usage (Strictly 3 Modes):
#   sudo /usr/local/bin/cloudtech-deploy.sh --pre-backup  # Snapshot release code before rsync
#   sudo /usr/local/bin/cloudtech-deploy.sh               # Install deps, reload PM2, verify health
#   sudo /usr/local/bin/cloudtech-deploy.sh --rollback    # Deterministic rollback to snapshot
# =============================================================================

set -euo pipefail

APP_DIR="${CT_APP_DIR:-/var/www/cloudtechnologies}"
DATA_DIR="${CT_DATA_DIR:-/var/lib/cloudtechnologies/data}"
UPLOADS_DIR="${CT_UPLOADS_DIR:-/var/lib/cloudtechnologies/uploads}"
ENV_FILE="${CT_ENV_FILE:-/etc/cloudtechnologies/server.env}"
BACKUP_ROOT="${CT_BACKUP_ROOT:-/var/backups/cloudtechnologies}"
SNAPSHOT_DIR="${BACKUP_ROOT}/deploy-snapshots"
PM2_APP_NAME="${CT_PM2_APP:-cloudtech-api}"
ECOSYSTEM_FILE="${CT_ECOSYSTEM_FILE:-$APP_DIR/ecosystem.config.cjs}"
PORT="${PORT:-5000}"
DEPLOY_USER="${CT_DEPLOY_USER:-cloudtech-deploy}"
WEB_GROUP="${CT_WEB_GROUP:-www-data}"
MAX_SNAPSHOTS="${CT_MAX_SNAPSHOTS:-5}"

TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
ROLLBACK_ARCHIVE="${SNAPSHOT_DIR}/rollback_release.tar.gz"
HISTORY_ARCHIVE="${SNAPSHOT_DIR}/pre_deploy_${TIMESTAMP}.tar.gz"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"

if [ "$(id -u)" -ne 0 ]; then
  echo "::error::[CloudTechDeploy] Must execute as root (via sudo)." >&2
  exit 1
fi

for util in tar curl node npm; do
  if ! command -v "$util" >/dev/null 2>&1; then
    echo "::error::[CloudTechDeploy] Missing required utility '$util'." >&2
    exit 1
  fi
done

PM2_BIN=""
for candidate in /usr/local/bin/pm2 /usr/bin/pm2 "$(command -v pm2 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    PM2_BIN="$candidate"
    break
  fi
done

if [ -z "$PM2_BIN" ]; then
  echo "::error::[CloudTechDeploy] PM2 binary not found." >&2
  exit 1
fi

if [ ! -d "$APP_DIR" ]; then
  echo "::error::[CloudTechDeploy] Application directory '$APP_DIR' missing." >&2
  exit 1
fi

mkdir -p "$SNAPSHOT_DIR" "$DATA_DIR" "$UPLOADS_DIR" /var/log/pm2
chmod 700 "$BACKUP_ROOT" "$SNAPSHOT_DIR"

enforce_permissions() {
  chown "$DEPLOY_USER:$WEB_GROUP" "$APP_DIR"
  find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name '.env*' -exec chown -R "$DEPLOY_USER:$WEB_GROUP" {} + 2>/dev/null || true

  for d in css js images deployment; do
    if [ -d "$APP_DIR/$d" ]; then
      find "$APP_DIR/$d" -type d -exec chmod 755 {} +
      find "$APP_DIR/$d" -type f -exec chmod 644 {} +
    fi
  done
  find "$APP_DIR" -maxdepth 1 -type f \( -name '*.html' -o -name '*.xml' -o -name '*.txt' \) -exec chmod 644 {} +

  # Persistent customer storage outside release dir (Nginx www-data needs read/traverse for /uploads/)
  chown root:"$WEB_GROUP" /var/lib/cloudtechnologies
  chmod 751 /var/lib/cloudtechnologies
  chown -R root:root "$DATA_DIR"
  find "$DATA_DIR" -type d -exec chmod 750 {} +
  find "$DATA_DIR" -type f -exec chmod 640 {} +

  chown -R root:"$WEB_GROUP" "$UPLOADS_DIR"
  find "$UPLOADS_DIR" -type d -exec chmod 755 {} +
  find "$UPLOADS_DIR" -type f -exec chmod 644 {} +

  if [ -f "$ENV_FILE" ]; then
    chown root:root "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
}

check_local_health() {
  local code="000"
  for _ in 1 2 3 4 5; do
    code="$(curl -s -o /dev/null -w "%{http_code}" "$HEALTH_URL" || echo "000")"
    if [ "$code" -eq 200 ]; then
      echo "$code"
      return 0
    fi
    sleep 2
  done
  echo "$code"
  return 1
}

perform_deterministic_rollback() {
  echo ">>> [CloudTechDeploy] Performing deterministic rollback..."

  if [ ! -f "$ROLLBACK_ARCHIVE" ] || ! tar -tzf "$ROLLBACK_ARCHIVE" >/dev/null 2>&1; then
    echo "::error::[CloudTechDeploy] Rollback archive missing or corrupt: '$ROLLBACK_ARCHIVE'." >&2
    return 1
  fi

  # Remove current release code only; NEVER touch /var/lib/cloudtechnologies or /etc/cloudtechnologies
  find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name 'server' -exec rm -rf {} +
  if [ -d "$APP_DIR/server" ]; then
    find "$APP_DIR/server" -mindepth 1 -maxdepth 1 ! -name 'node_modules' -exec rm -rf {} +
  fi

  tar -xzf "$ROLLBACK_ARCHIVE" -C "$APP_DIR"
  if [ ! -d "$APP_DIR/server/node_modules" ] && [ -f "$APP_DIR/server/package-lock.json" ]; then
    (cd "$APP_DIR/server" && npm ci --omit=dev --no-audit --no-fund)
  fi

  enforce_permissions

  export PM2_HOME="/root/.pm2"
  "$PM2_BIN" restart "$ECOSYSTEM_FILE" --only "$PM2_APP_NAME" --update-env || "$PM2_BIN" start "$ECOSYSTEM_FILE"

  local rb_code
  rb_code="$(check_local_health || true)"
  if [ "$rb_code" -eq 200 ]; then
    echo ">>> [CloudTechDeploy] Rollback verified healthy (HTTP 200)."
    "$PM2_BIN" save
    return 0
  fi

  echo "::error::[CloudTechDeploy] CRITICAL: Post-rollback health check failed (HTTP $rb_code)!" >&2
  return 1
}

if [ "$#" -gt 1 ]; then
  echo "::error::[CloudTechDeploy] Permitted usage: $0 [--pre-backup | --rollback]" >&2
  exit 1
fi

ACTION="${1:-deploy}"

case "$ACTION" in
  --pre-backup)
    echo ">>> [CloudTechDeploy] Snapshotting current release before code sync..."
    cd "$APP_DIR"
    if [ -f "server/server.js" ]; then
      TMP_ARCHIVE="${SNAPSHOT_DIR}/tmp_snapshot_$$.tar.gz"
      tar -czf "$TMP_ARCHIVE" \
        --exclude='./server/node_modules' \
        --exclude='./.git' \
        --exclude='./.env*' \
        --exclude='./server/.env*' \
        --exclude='./.persistent-storage' \
        --exclude='./uploads' \
        --exclude='*.log' \
        .
      if ! tar -tzf "$TMP_ARCHIVE" >/dev/null 2>&1; then
        rm -f "$TMP_ARCHIVE"
        echo "::error::[CloudTechDeploy] Backup integrity verification failed." >&2
        exit 1
      fi
      chmod 600 "$TMP_ARCHIVE"
      mv -f "$TMP_ARCHIVE" "$HISTORY_ARCHIVE"
      cp -f "$HISTORY_ARCHIVE" "$ROLLBACK_ARCHIVE"
      chmod 600 "$HISTORY_ARCHIVE" "$ROLLBACK_ARCHIVE"
      ls -t "${SNAPSHOT_DIR}"/pre_deploy_*.tar.gz 2>/dev/null | tail -n +$((MAX_SNAPSHOTS + 1)) | xargs -r rm -f
      echo ">>> [CloudTechDeploy] Snapshot saved: $ROLLBACK_ARCHIVE"
    else
      echo ">>> [CloudTechDeploy] Initial deployment detected; skipping code snapshot."
    fi
    exit 0
    ;;

  --rollback)
    perform_deterministic_rollback
    exit $?
    ;;

  deploy)
    cd "$APP_DIR"
    echo ">>> [1/4] Enforcing permissions..."
    enforce_permissions

    echo ">>> [2/4] Installing production dependencies (server/package-lock.json)..."
    (cd "$APP_DIR/server" && npm ci --omit=dev --no-audit --no-fund)
    chown -R root:root "$APP_DIR/server/node_modules"

    echo ">>> [3/4] Starting/restarting PM2 process: $PM2_APP_NAME..."
    export PM2_HOME="/root/.pm2"
    if "$PM2_BIN" describe "$PM2_APP_NAME" > /dev/null 2>&1; then
      "$PM2_BIN" restart "$ECOSYSTEM_FILE" --only "$PM2_APP_NAME" --update-env
    else
      "$PM2_BIN" start "$ECOSYSTEM_FILE"
    fi

    echo ">>> [4/4] Verifying local health check at $HEALTH_URL..."
    HEALTH_CODE="$(check_local_health || true)"
    if [ "$HEALTH_CODE" -ne 200 ]; then
      echo "::error::[CloudTechDeploy] Health check failed (HTTP $HEALTH_CODE)! Triggering rollback..." >&2
      perform_deterministic_rollback || true
      "$PM2_BIN" logs "$PM2_APP_NAME" --lines 25 --nostream || true
      exit 1
    fi

    "$PM2_BIN" save
    echo ">>> [CloudTechDeploy] Deployment verified healthy (HTTP 200)."
    exit 0
    ;;

  *)
    echo "::error::[CloudTechDeploy] Unknown option '$ACTION'." >&2
    exit 1
    ;;
esac
