# Planned Open-Source Reference App

*The eventual goal: one runnable open-source application per article. This document
sketches the app that demonstrates the cross-cluster Postgres lease end to end.*

---

## 1. What it does

**Cross-Cluster Lease Lab** — a small, self-contained tool that lets anyone
**simulate and then run** the disclosed mechanism:

1. **Define a logical worker** and the set of **environments** (e.g. `A`, `B`,
   `onprem`) that replicate it.
2. **Step the simulation** — advance virtual time and have any environment "tick"
   the single compare-and-set against one shared `fleet_home` row, observing
   `ACTIVE` / `STANDBY` for each.
3. **Inject events** — crash an active environment, recover it, **flip the
   configured home** (graceful failback), drop the DB on one side.
4. **Watch the invariants** — a live panel asserts **at most one active**
   environment, **bounded crash-failover**, and **non-flapping failback** (the
   home converges with a single handover, no oscillation).
5. **Run for real** — point the same engine at an actual PostgreSQL instance
   (`STORE_MODE=postgres`, schema in `src/schema.sql`) and start two worker
   processes with different `ENV_ID`s; the panel reads the live row.

Its single most important demonstration: **flip the home** while both
environments are running and show that the previous home **yields once and cannot
re-grab the lease** — the property a symmetric naïve lease lacks.

## 2. Minimal architecture

```mermaid
flowchart LR
    UI["Static UI<br/>(vanilla JS + fetch)"] -- HTTP/JSON --> API["HTTP API<br/>(Node http server)"]
    API --> ENGINE["Lease engine<br/>(src/lease.js, this repo)"]
    ENGINE --> STORE[("Store<br/>in-memory sim or Postgres<br/>(src/schema.sql)")]
    API --> SIM["/tick, /event<br/>step the simulation"]
    API --> STATE["/state<br/>row + per-env ACTIVE/STANDBY + invariant checks"]
```

- **Engine** — the clean-room `src/lease.js` from this repository, unchanged. It
  implements the exact compare-and-set against either an in-memory row or a real
  Postgres row.
- **API** — a thin Node HTTP layer (no framework) exposing `POST /worker`,
  `POST /tick`, `POST /event` (crash/recover/flip-home/db-loss), and `GET /state`.
- **Store** — in-memory simulated row by default; an optional Postgres adapter
  backed by `src/schema.sql` for a real multi-process run.
- **UI** — a single static page (vanilla JS + `fetch`, no CDN, no framework) with
  per-environment ACTIVE/STANDBY indicators, an event panel, and a live invariant
  checklist.

## 3. How it maps to the invention

| App element | Whitepaper section | Inventive aspect |
|-------------|--------------------|------------------|
| "Define worker + environments" | §3 summary, §5 data model | 1, 2 |
| "Tick" button → one CAS per env | §3, §4.1 | 3, 8 |
| Two-branch decision visualizer | §4.1 (Figure 2) | 4, 6, 7 |
| "Crash active env" event | §4 auto-failover | 4, 6 |
| "Flip configured home" event | §4.2 (Figure 4) | 5, 9 |
| Non-flap invariant panel | §4.2 | 5, 9 |
| Long-task + heartbeat toggle | §4.3 (Figure 5) | 10, 11, 12 |
| "Drop DB on env" event | §4.6 | 13 |
| Work-queue with SKIP LOCKED | §4.5 (Figure 6) | 14 |
| Idempotent seed | §4.4 | 15 |
| Gating on/off toggle | §4.7 | 16 |

## 4. Deployment sketch (generic Kubernetes — two clusters)

The lab ships as a single container. To exercise the *cross-cluster* property,
deploy the **same** image into **two** clusters, both pointing at **one** shared
PostgreSQL, with different `ENV_ID`s. The manifests below are **generic templates** —
no cluster-specific identifiers. Replace `REGISTRY`, image tag, `ENV_ID`, and the
Postgres connection secret.

```dockerfile
# Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev || true
COPY . .
EXPOSE 8080
CMD ["node", "server.js"]
```

```yaml
# k8s/deployment.yaml (apply in EACH cluster with a distinct ENV_ID)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: lease-lab
  labels: { app: lease-lab }
spec:
  replicas: 1                       # one logical worker per cluster
  selector: { matchLabels: { app: lease-lab } }
  template:
    metadata: { labels: { app: lease-lab } }
    spec:
      containers:
        - name: lease-lab
          image: REGISTRY/lease-lab:1.0
          ports: [ { containerPort: 8080 } ]
          env:
            - name: STORE_MODE
              value: "postgres"
            - name: ENV_ID
              value: "A"            # set "B" in the other cluster
            - name: GATING_ENABLED
              value: "true"
            - name: PG_DSN
              valueFrom:
                secretKeyRef: { name: lease-lab-pg, key: dsn }   # you provide this
          readinessProbe:
            httpGet: { path: /state, port: 8080 }
            initialDelaySeconds: 3
          resources:
            requests: { cpu: "50m", memory: "64Mi" }
            limits:   { cpu: "250m", memory: "128Mi" }
---
apiVersion: v1
kind: Service
metadata: { name: lease-lab }
spec:
  selector: { app: lease-lab }
  ports: [ { port: 80, targetPort: 8080 } ]
```

```bash
# Build, push, deploy into two clusters (generic; substitute your registry)
docker build -t REGISTRY/lease-lab:1.0 .
docker push REGISTRY/lease-lab:1.0
kubectl --context clusterA apply -f k8s/deployment.yaml   # ENV_ID=A
kubectl --context clusterB apply -f k8s/deployment.yaml   # ENV_ID=B  (edit env)
```

The Postgres connection string is supplied by a Kubernetes Secret **you** create
(never committed). In the default in-memory simulation mode (`STORE_MODE=memory`)
no database and no secret are required.

## 5. Roadmap

| Phase | Deliverable |
|-------|-------------|
| P0 | Wrap `src/lease.js` in the Node HTTP API; in-memory simulated row. |
| P1 | Static UI with per-env ACTIVE/STANDBY + event buttons + invariant panel. |
| P2 | Postgres adapter backed by `src/schema.sql`; `STORE_MODE=postgres`. |
| P3 | Long-task + heartbeat visualization; `TTL ≥ 2× heartbeat` validator. |
| P4 | Containerize; publish generic two-cluster K8s/Helm manifests. |
| P5 | Property tests: at-most-one-active, bounded failover, non-flapping failback. |

The app is intentionally dependency-light and framework-free so it remains a clear,
auditable demonstration of the disclosed method rather than a production product.
