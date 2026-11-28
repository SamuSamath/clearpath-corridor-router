# clearpath-corridor-router: Architecture

Service-level view. For the whole system (dual-plane design, Condense exposure matrix, topic contract, alert algorithms) see [ClearPath ARCHITECTURE.md](https://github.com/SamuSamath/ClearPath/blob/main/ARCHITECTURE.md).

> **Synthetic sandbox only.** Simulated data. Never controls real vehicles or touches live infrastructure.

## Condense pipeline

This repository (highlighted) is the Custom Transform. Full schemas, the matrix and the algorithms are in the [system architecture](https://github.com/SamuSamath/ClearPath/blob/main/ARCHITECTURE.md).

```mermaid
flowchart TB
  subgraph EDGE["Frontend Edge (Vercel)"]
    UI_DASH["Control Room Dashboard<br/>Live Map • 220 Fleet • Junction Console"]
    UI_MOBILE["Mobile SMS Deep Links<br/>/live/:segment • /junction/:id"]
  end
  subgraph CONDENSE["Condense Streaming Platform (Docker Containers • PORT=8080)"]
    GW["clearpath-ws-gateway<br/>Output Connector • Expose HTTP(s): ON<br/>SnapshotCache RAM • 50ms WS Micro-Batcher"]
    KAFKA[("Condense Apache Kafka (SASL_PLAINTEXT)<br/>no-name_.ambulance-telemetry<br/>no-name_.road-users-state<br/>no-name_.junction-state<br/>no-name_.routed-alerts")]
    ROUTER["clearpath-corridor-router<br/>Custom Transform • Expose HTTP(s): OFF<br/>SEG-* Filter • Heading Dot-Product • 1x SMS Dedup"]
    SIM["clearpath-corridor-simulator<br/>Input Connector • Expose HTTP(s): ON<br/>BLR-CORRIDOR-01 • 220 Vehicles • 4 Junctions"]
  end
  UI_DASH & UI_MOBILE <-->|"WSS Real-Time Frames<br/>(INITIAL_SNAPSHOT, TELEMETRY_TICK, ROUTED_ALERT)"| GW
  UI_DASH & UI_MOBILE -.->|"HTTPS Operator Commands<br/>(POST /api/emergency, /speed, /clear, /gps/live, /reset)"| GW
  GW -.->|"Internal HTTPS BFF Proxy (SIMULATOR_URL)<br/>Human-Triggered Control Plane Only"| SIM
  SIM -->|"Produces 3 Telemetry Topics"| KAFKA
  KAFKA -->|"Consumes 3 Topics"| ROUTER
  ROUTER -->|"Produces Filtered Alerts"| KAFKA
  KAFKA -->|"Consumes All 4 Topics"| GW
  classDef client fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,color:#0f172a
  classDef connector fill:#e0e7ff,stroke:#4f46e5,stroke-width:2px,color:#0f172a
  classDef transform fill:#fef3c7,stroke:#d97706,stroke-width:2px,color:#0f172a
  classDef kafka fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#0f172a
  classDef activeService stroke:#1d4ed8,stroke-width:4px
  class UI_DASH,UI_MOBILE client
  class GW,SIM connector
  class ROUTER transform
  class KAFKA kafka
  class ROUTER activeService
```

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
  subgraph S3["Stage 3: Custom Transform"]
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
