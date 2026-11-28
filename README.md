# ClearPath Corridor Router (Condense Transform)

Architecture: see [ARCHITECTURE.md](./ARCHITECTURE.md) (service level) and the [system architecture](https://github.com/SamuSamath/ClearPath/blob/main/ARCHITECTURE.md) (dual-plane design, Condense deployment matrix, topic contract).

```mermaid
flowchart LR
  subgraph S1["Stage 1: Input Connector"]
    SIM["clearpath-corridor-simulator<br/>Role: Input Connector<br/>Expose HTTP(s): ON (:8080) • Expose TCP: OFF<br/>Emitters: 1000ms Ambulance • 2000ms 220-Fleet Batch • 5000ms + Instant Clear"]
  end
  subgraph S2["Stage 2: ACL-Prefixed Kafka Topics (no-name_.*)"]
    T1["no-name_.ambulance-telemetry<br/>Key: ambulance_id • 1000ms"]
    T2["no-name_.road-users-state<br/>Key: user_id • 2000ms (145 SEG + 75 CROSS)"]
    T3["no-name_.junction-state<br/>Key: junction_id • 5000ms + Interrupt"]
    T4["no-name_.routed-alerts<br/>Key: recipient_id • Event-Driven"]
  end
  subgraph S3["Stage 3: Custom Transform (this repo)"]
    RT["clearpath-corridor-router<br/>Role: Custom Transform<br/>Expose HTTP(s): OFF • Expose TCP: OFF<br/>Group: no-name_router-group<br/>Drop 75 CROSS-* -> Haversine and Heading >= 0 -> 1x SMS Set Dedup -> CLEARED Gate"]
  end
  subgraph S4["Stage 4: Output Connector"]
    GW["clearpath-ws-gateway<br/>Role: Output Connector<br/>Expose HTTP(s): ON (:8080) • Expose TCP: OFF<br/>Group: no-name_ws-gateway-group<br/>SnapshotCache hydration • 50ms ROAD_USERS_TICK coalescing<br/>SIMULATOR_URL human-command proxy"]
  end
  SIM --> T1 & T2 & T3
  T1 & T2 & T3 --> RT
  RT --> T4
  T1 & T2 & T3 & T4 --> GW
  GW -.->|"Human-triggered commands"| SIM
  classDef connector fill:#e0e7ff,stroke:#4f46e5,stroke-width:2px,color:#0f172a
  classDef transform fill:#fef3c7,stroke:#d97706,stroke-width:2px,color:#0f172a
  classDef kafka fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#0f172a
  classDef activeService stroke:#1d4ed8,stroke-width:4px
  class SIM,GW connector
  class RT transform
  class T1,T2,T3,T4 kafka
  class RT activeService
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
