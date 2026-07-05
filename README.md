# Nanoservices Checkout System in K3s

Enterprise Architecture Design CA2

Kubernetes-based nanoservices e-commerce platform with security hardening, observability, and operational troubleshooting enhancements implemented for CA2.

## Project Overview

This project extends the CA1 nanoservices platform by improving:

- Kubernetes security posture
- Service-to-service traffic control
- Distributed observability
- Operational troubleshooting visibility
- Container hardening
- Vulnerability assessment workflows

The platform runs on K3s using multiple Node.js nanoservices communicating over HTTP.

---

## Architecture Components

### Core Services

- Gateway Service
- Checkout Service
- Pricing Service
- Inventory Service
- PostgreSQL Database

### Platform Components

- K3s Kubernetes
- Traefik Ingress Controller
- KEDA Autoscaling
- OpenTelemetry Collector

---

## Implemented Security Improvements

### Network Security

- Kubernetes NetworkPolicies
- Restricted east-west traffic
- Explicit checkout ingress/egress controls

### Container Hardening

- Non-root containers
- Dropped Linux capabilities
- `readOnlyRootFilesystem`
- Hardened security contexts

---

## Observability Features

### Structured Logging

- JSON-based logs
- Request correlation using `X-Request-Id`
- Cross-service request tracing

### OpenTelemetry Integration

- Distributed tracing
- OTLP HTTP export
- Centralized telemetry collection

### Operational Diagnostics

- Kubernetes pod inspection
- Event analysis
- Runtime troubleshooting workflows

---

## Security Testing

### Tools Used

| Tool | Purpose |
|---|---|
| Trivy | Container vulnerability scanning |
| kube-linter | Kubernetes manifest analysis |
| kubectl logs/events/describe | Runtime diagnostics |

---

## Failure Scenario Demonstrated

A controlled operational failure scenario was implemented to validate observability workflows.

Scenario:
- Checkout scaled to zero using KEDA
- Pod startup failed with `ErrImagePull`
- Request tracing and Kubernetes diagnostics were used to identify the root cause

---

## Repository Structure

```text
.
├── manifests/
├── services/
│   ├── gateway/
│   ├── checkout/
│   ├── pricing/
│   └── inventory/
└── README.md
