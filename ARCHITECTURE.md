# clearpath-corridor-router: Architecture

Service-level view. For the whole system (dual-plane design, Condense exposure matrix, topic contract, alert algorithms) see [ClearPath ARCHITECTURE.md](https://github.com/SamuSamath/ClearPath/blob/main/ARCHITECTURE.md).

> **Synthetic sandbox only.** Simulated data. Never controls real vehicles or touches live infrastructure.

## Role

Condense **Custom Transform**. It reads ambulance, road-user and junction state and emits `RoutedAlert` messages. It holds no database: all state is in memory and is rebuilt from Kafka.

## Components

```mermaid
flowchart LR
  K1[(telemetry / road users / junctions)] --> RUN[KafkaStreamRunner]
  RUN --> PROC[RoutingProcessor]
  PROC --> STORE[CorridorStateStore]
  PROC --> POL[AlertPolicy]
  PROC -->|emitAlert| OUT[outbox]
  OUT --> RUN
  RUN --> K2[(routed-alerts)]
```

| Module | Responsibility |
|---|---|
| `src/messaging/KafkaStreamRunner.js` | consume three topics; route messages; publish alerts in one batch |
| `src/services/RoutingProcessor.js` | routing rules; no Kafka or Express imports |
| `src/state/CorridorStateStore.js` | road users, junctions, active alerts, SMS dedup, counters |
| `src/domain/AlertPolicy.js` | horizons, ETA, severity, alert construction |
| `src/utils/geoMath.js` | haversine; heading dot product |
| `src/api/HealthServer.js` | `GET /health` |

## Inputs and outputs

| Direction | Topic | Key | Notes |
|---|---|---|---|
| in | `<TEAM_PREFIX>.ambulance-telemetry` | `ambulance_id` | every second |
| in | `<TEAM_PREFIX>.road-users-state` | `user_id` | one message per user |
| in | `<TEAM_PREFIX>.junction-state` | `junction_id` | one message per junction |
| out | `<TEAM_PREFIX>.routed-alerts` | `recipient_id` | one `RoutedAlert` per message, sent in a batch per flush |

Consumer group: `<TEAM_PREFIX>router-group`.

## Routing rules

| Rule | Behaviour |
|---|---|
| Corridor filter | road users not starting with `SEG-` are dropped and counted as `offRouteDropped` |
| Road-user alert | ahead of the ambulance and within 1500 m; severity by ETA and distance |
| Road-user clear | not ahead and more than 35 m away, if previously alerted: `CLEARED` |
| Junction pre-alert | in `upcoming_junctions` and within 1800 m; IMMEDIATE if ETA <= 35 s |
| Junction clear | leaves `upcoming_junctions`: `CLEARED` |
| Emergency off | every active alert for that ambulance: `CLEARED` |
| SMS dedup | key `${ambulance_id}:${recipient_id}`; first alert `send_sms_now: true`, later `false` |

ETA: road user `max(1, round(distance / max((amb - user) km/h as m/s, 4)))`; junction `max(1, round(distance / max(amb km/h as m/s, 5)))`.

Every alert carries `segment_id`. Junction alerts map `JNC-0n` to `SEG-0n`.

## Health

`GET /health` returns the store snapshot: ambulance id, emergency flag, counts of road users, junctions and active alerts, and `corridorMatched`, `offRouteDropped`, `smsDeduplicated`, `processedEvents`.

## Condense settings

| Setting | Value |
|---|---|
| Role | Custom Transform |
| Expose HTTP(s) | OFF (health checks stay inside Condense) |
| Expose TCP | OFF |
| PORT | 8080 (local runs use 8081) |
| Consumer group | `<TEAM_PREFIX>router-group` |
| Environment variable names | `KAFKA_BROKER`, `KAFKA_SASL_MECHANISM`, `KAFKA_SSL`, `KAFKA_SSL_REJECT_UNAUTHORIZED`, `KAFKA_USERNAME`, `KAFKA_PASSWORD`, `TEAM_PREFIX`, `PORT` |

Expose settings are per the team deployment specification and are not verified in the Condense console.

## Limitations

- The router does not act on `officer_status: LANE_CLEARED`. It stores the junction and nothing more.
- When the ambulance reports 0 km/h, ETA uses 40 km/h, so a paused ambulance still gets a finite ETA.
- Alerts are distance-based (1500 m and 1800 m), not ETA-based like the frontend sandbox.
- Every alert lists the SMS channel in `channels`, even when `send_sms_now` is `false`.
