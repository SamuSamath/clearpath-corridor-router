# ClearPath Corridor Router (Condense Transform)

Architecture: see [ARCHITECTURE.md](./ARCHITECTURE.md) (service level) and the [system architecture](https://github.com/SamuSamath/ClearPath/blob/main/ARCHITECTURE.md) (dual-plane design, Condense deployment matrix, topic contract).

```mermaid
flowchart LR
  SIM[Simulator - Input Connector] --> K[(Kafka topics)] --> RT[Router - Transform] --> K
  K --> GW[Gateway - Output Connector] --> UI[ClearPath UI on Vercel]
  UI -->|REST control| GW --> SIM
```

Phase 2 of the ClearPath pipeline. This service is a **Condense custom transform**: it consumes the simulator's three state topics, decides which road users and junctions need an emergency alert, and publishes `RoutedAlert` messages. It runs inside Condense and can also run locally next to `clearpath-corridor-simulator` (router on `PORT=8081`, simulator on `8080`).

## Scope and disclaimers

- **Synthetic sandbox data only.** The corridor, vehicles and signals are simulated. The service never controls real vehicles or touches live infrastructure. This follows the Configure 2026 rule "Stay in a Sandbox".
- **AI-assisted scaffolding.** The code was drafted with AI assistance (Devin) and reviewed by the team. Behaviour is covered by the unit and HTTP tests in `test/`. A live run against the Condense broker is a separate verification step.
- **License:** MIT. See `LICENSE`.

## Architecture

```
src/
  config/env.js                        validates environment variables (names only in errors)
  utils/geoMath.js                     pure geodesy: haversine, heading dot product
  domain/AlertPolicy.js                corridor rules, ETA, severity, alert construction
  state/CorridorStateStore.js          in-memory state: road users, junctions, active alerts, SMS dedup, counters
  services/RoutingProcessor.js         pure routing logic; emits alerts through a callback (no Kafka)
  messaging/KafkaStreamRunner.js       consume three topics, route messages, publish alerts in one batch
  api/HealthServer.js                  GET /health with live store metrics
  index.js                             composition root, graceful shutdown
```

`RoutingProcessor` has no Kafka or Express imports, so the rules are tested without a broker.

## Kafka topics

Topic names use the team prefix `<TEAM_PREFIX>.<topic>`. The consumer group is `<TEAM_PREFIX>router-group`.

| Direction | Topic | Key | Payload |
|---|---|---|---|
| in | `ambulance-telemetry` | `ambulance_id` | ambulance telemetry (one per second) |
| in | `road-users-state` | `user_id` | one road-user state per message |
| in | `junction-state` | `junction_id` | one junction state per message |
| out | `routed-alerts` | `recipient_id` | one `RoutedAlert` per message |

`RoutedAlert` fields: `alert_id, ambulance_id, recipient_type (ROAD_USER | TRAFFIC_POLICE), recipient_id, segment_id, channels, send_sms_now, severity, eta_seconds, distance_meters, sms_text, audio_and_banner_text, deep_link_url, timestamp`. Every alert carries `segment_id`.

## Routing rules

- **Off-route filter:** road users whose `segment_id` does not start with `SEG-` are dropped (`CROSS-*`).
- **Road users:** an alert is raised for a user ahead of the ambulance within 1500 m. Severity uses ETA and distance. A user that falls behind by more than 35 m gets a `CLEARED` alert.
- **Junctions:** a pre-alert is raised for each upcoming junction within 1800 m. It clears when the junction leaves `upcoming_junctions`.
- **Emergency off:** every active alert for that ambulance is cleared.
- **SMS deduplication:** the first alert for each ambulance and recipient carries `send_sms_now: true`. Later alerts carry `false`.

## Health API

`GET /health` returns the store snapshot: ambulance id and emergency flag, counts of road users, junctions and active alerts, and cumulative `corridorMatched`, `offRouteDropped`, `smsDeduplicated` and `processedEvents`.

## Configuration

Copy `.env.example` to `.env` and fill in the Condense values. Never commit `.env`.

| Variable | Required | Default | Notes |
|---|---|---|---|
| `KAFKA_BROKER` | yes | | comma-separated list |
| `KAFKA_SASL_MECHANISM` | no | `scram-sha-256` | `plain`, `scram-sha-256` or `scram-sha-512` (case-insensitive) |
| `KAFKA_SSL` | no | `false` | `false` for SASL_PLAINTEXT |
| `KAFKA_SSL_REJECT_UNAUTHORIZED` | no | `false` | used only when `KAFKA_SSL=true` |
| `KAFKA_USERNAME` | yes | | |
| `KAFKA_PASSWORD` | yes | | |
| `TEAM_PREFIX` | yes | | topic and ACL prefix |
| `PORT` | no | `8080` | set `8081` to run beside the simulator |

## Run

```bash
npm install
npm test          # node --test: config, policy, processor, runner, health
npm start         # needs a populated .env with real Condense credentials
```

## Known behaviour to review

- **Distance horizon, not time:** the router alerts within 1500 m (road users) and 1800 m (junctions). The frontend sandbox alerts within a 120 s ETA. The two are close at 42 km/h but not identical.
- **Channels on follow-up alerts:** every alert lists `SMS_BROADCAST_LINK` (or `JUNCTION_LINK`) in `channels`, even when `send_sms_now` is `false`. The sandbox drops the SMS channel on follow-ups.
- **Stopped ambulance:** ETA uses 40 km/h when the ambulance reports 0 km/h, so a paused ambulance still gets a finite ETA.
