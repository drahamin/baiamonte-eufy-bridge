#!/usr/bin/with-contenv bashio

umask 077

CONFIG_PATH=/data/eufy-security-ws-config.json

EUFY_USERNAME="$(bashio::config 'username')"
EUFY_PASSWORD="$(bashio::config 'password')"
EUFY_COUNTRY="$(bashio::config 'country')"
TRUSTED_DEVICE_NAME="$(bashio::config 'trusted_device_name')"

read_integer_option() {
    local option="$1"
    local fallback="$2"
    local value
    value="$(bashio::config "$option")"
    if [[ "$value" =~ ^[0-9]+$ ]]; then
        printf '%s' "$value"
    else
        bashio::log.warning "Invalid or missing ${option}; using ${fallback}"
        printf '%s' "$fallback"
    fi
}

read_boolean_option() {
    local option="$1"
    local fallback="$2"
    local value
    value="$(bashio::config "$option")"
    value="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')"
    case "$value" in
        true | 1 | yes | on) printf 'true' ;;
        false | 0 | no | off) printf 'false' ;;
        *)
            bashio::log.warning "Invalid or missing ${option}; using ${fallback}"
            printf '%s' "$fallback"
            ;;
    esac
}

read_array_option() {
    local option="$1"
    local value
    value="$(bashio::config "$option")"
    if jq -e 'type == "array"' >/dev/null 2>&1 <<<"$value"; then
        printf '%s' "$value"
    else
        bashio::log.warning "Invalid or missing ${option}; using an empty list"
        printf '[]'
    fi
}

EVENT_DURATION_SECONDS="$(read_integer_option 'event_duration' '10')"
POLLING_INTERVAL_MINUTES="$(read_integer_option 'polling_interval' '10')"
ACCEPT_INVITATIONS="$(read_boolean_option 'accept_invitations' 'true')"
SNAPSHOT_CACHE="$(read_boolean_option 'snapshot_cache' 'true')"
MEGA_INVENTORY_DIAGNOSTICS="$(read_boolean_option 'mega_inventory_diagnostics' 'true')"
FIRMWARE_RESEARCH="$(read_boolean_option 'firmware_research' 'false')"
STATIONS_JSON="$(read_array_option 'stations')"

BRIDGE_PORT="$(read_integer_option 'port' '3000')"
PORT_OPTION="--port ${BRIDGE_PORT}"

DEBUG_OPTION=""
if bashio::config.true 'debug'; then
    DEBUG_OPTION="-v"
fi

IPV4_FIRST_NODE_OPTION=""
if bashio::config.true 'ipv4first'; then
    IPV4_FIRST_NODE_OPTION="--dns-result-order=ipv4first"
fi

JSON_STRING="$(jq -n \
    --arg username "$EUFY_USERNAME" \
    --arg password "$EUFY_PASSWORD" \
    --arg country "$EUFY_COUNTRY" \
    --arg trusted_device_name "$TRUSTED_DEVICE_NAME" \
    --argjson event_duration_seconds "$EVENT_DURATION_SECONDS" \
    --argjson polling_interval_minutes "$POLLING_INTERVAL_MINUTES" \
    --argjson accept_invitations "$ACCEPT_INVITATIONS" \
    --argjson snapshot_cache "$SNAPSHOT_CACHE" \
    --argjson mega_inventory_diagnostics "$MEGA_INVENTORY_DIAGNOSTICS" \
    --argjson firmware_research "$FIRMWARE_RESEARCH" \
    --argjson stations "$STATIONS_JSON" \
    '(
      {
        username: $username,
        password: $password,
        persistentDir: "/data",
        country: $country,
        eventDurationSeconds: $event_duration_seconds,
        pollingIntervalMinutes: $polling_interval_minutes,
        acceptInvitations: $accept_invitations,
        snapshotCache: $snapshot_cache,
        megaInventoryDiagnostics: $mega_inventory_diagnostics,
        firmwareResearch: $firmware_research,
        firmwareResearchDir: "/share/baiamonte-eufy/firmware",
        enableEmbeddedPKCS1Support: true
      }
      + (if $trusted_device_name != "" then {trustedDeviceName: $trusted_device_name} else {} end)
      + (if ($stations | length) > 0 then {
          stationIPAddresses: ($stations | map({key: .serial_number, value: .ip_address}) | from_entries)
        } else {} end)
    )')"

if bashio::config.has_value 'username' && bashio::config.has_value 'password'; then
    echo "$JSON_STRING" > "$CONFIG_PATH"
    chmod 0600 "$CONFIG_PATH"
    # No --security-revert=CVE-2023-46809: Node 24 dropped that revert token and
    # aborts on startup if it's passed. eufy-security-ws@3.0.1 instead defaults
    # config.enableEmbeddedPKCS1Support=true, so eufy-security-client uses its
    # pure-JS PKCS#1 v1.5 path and the P2P RSA handshake keeps working.
    # See bropat/eufy-security-ws#564.
    export BAIAMONTE_STANDALONE_RECORDING_MODULE="/opt/baiamonte-standalone/reader.cjs"
    export BAIAMONTE_STANDALONE_RECORDING_CAMERA=""
    export BAIAMONTE_S100_RECORDING_MODULE="/opt/baiamonte-standalone/s100-reader.cjs"
    if bashio::config.has_value 'standalone_recording_camera'; then
        trial_camera="$(bashio::config 'standalone_recording_camera')"
        if [[ "$trial_camera" =~ ^(T8171|T84A1)[A-Z0-9]{8,15}$ ]]; then
            export BAIAMONTE_STANDALONE_RECORDING_CAMERA="$trial_camera"
        fi
    fi
    export BAIAMONTE_BRIDGE_PORT="$BRIDGE_PORT"
    export BAIAMONTE_GUEST_PROFILE_OPTIONS="/data/options.json"
    export BAIAMONTE_GUEST_ARCHIVE_DIR="/share/baiamonte-eufy/guest-archive"
    export BAIAMONTE_DASHBOARD_PORT="8097"
    export BAIAMONTE_PRO_EVENT_HELPER="/opt/baiamonte-pro-events/pro_event_helper.py"
    export BAIAMONTE_PRO_EVENT_PYTHON="/opt/baiamonte-pro-events/venv/bin/python"
    export BAIAMONTE_SCTP_ORACLE="/opt/baiamonte-pro-events/sctp_oracle.cjs"
    export BAIAMONTE_PERSISTENT_FILE="/data/persistent.json"
    if bashio::config.true 'pro_c31_native_live'; then
        export BAIAMONTE_PRO_C31_NATIVE_LIVE=1
        if bashio::config.true 'pro_c31_native_ptz'; then
            export BAIAMONTE_PRO_C31_NATIVE_PTZ=1
        fi
    fi
    export BAIAMONTE_PRO_RTC_TRANSPORT="web"
    if bashio::config.has_value 'pro_rtc_transport'; then
        export BAIAMONTE_PRO_RTC_TRANSPORT="$(bashio::config 'pro_rtc_transport')"
    fi
    if bashio::config.true 'pro_native_recording'; then
        export BAIAMONTE_PRO_NATIVE_RECORDING=1
    fi
    if bashio::config.has_value 'pro_native_recording_probe'; then
        export BAIAMONTE_PRO_NATIVE_RECORDING_PROBE="$(bashio::config 'pro_native_recording_probe')"
    fi
    export BAIAMONTE_PRO_SIGNALING_MODE="scall"
    if bashio::config.has_value 'pro_signalling_mode'; then
        export BAIAMONTE_PRO_SIGNALING_MODE="$(bashio::config 'pro_signalling_mode')"
    fi
    export BAIAMONTE_PRO_SESSION_COMPATIBILITY="0"
    if bashio::config.true 'pro_session_compatibility'; then
        export BAIAMONTE_PRO_SESSION_COMPATIBILITY="1"
    fi
    if [[ "${BAIAMONTE_SKIP_DASHBOARD:-false}" != "true" ]]; then
        /usr/bin/node /opt/baiamonte-eufy-dashboard/server.cjs &
    fi
    # Home Assistant and the dashboard are local consumers. Keeping the command
    # socket on loopback prevents unauthenticated camera controls from being
    # reachable by arbitrary LAN clients.
    exec /usr/bin/node $IPV4_FIRST_NODE_OPTION /usr/src/app/node_modules/eufy-security-ws/dist/bin/server.js --host 127.0.0.1 --config "$CONFIG_PATH" $DEBUG_OPTION $PORT_OPTION
else
    bashio::log.fatal "Required parameters username and/or password not set. Starting aborted!"
fi
