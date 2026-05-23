'use strict';
const express = require('express');
const crypto = require('crypto');
const client = require('prom-client');
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { trace, SpanStatusCode } = require('@opentelemetry/api');

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter({
    url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || 'http://otel-collector:4318/v1/traces',
  }),
  instrumentations: [getNodeAutoInstrumentations()],
});

const register = new client.Registry();
client.collectDefaultMetrics({ register, timeout: 5000 });

const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code', 'svc'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.3, 1, 2, 5]
});

const httpRequestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code', 'svc']
});

register.registerMetric(httpRequestDurationSeconds);
register.registerMetric(httpRequestsTotal);

const app = express();
app.use(express.json({ limit: '50kb' }));

const PORT = Number(process.env.PORT) || 3002;
const TAX_RATE = Number(process.env.TAX_RATE) || 0.23;

function getReqId(req) {
  return req.header('x-request-id') || crypto.randomUUID();
}

app.use((req, res, next) => {
  const rid = getReqId(req);
  req.requestId = rid;
  res.setHeader('X-Request-Id', rid);
  if (req.path !== '/health') {
  console.log(JSON.stringify({
    rid,
    method: req.method,
    path: req.path,
    svc: 'pricing'
  }));
}
  next();
});

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const route = req.route && req.route.path ? req.route.path : req.path;
    const statusCode = String(res.statusCode);
    httpRequestsTotal.inc({ method: req.method, route, status_code: statusCode, svc: 'pricing' });
    httpRequestDurationSeconds.observe({ method: req.method, route, status_code: statusCode, svc: 'pricing' }, (Date.now() - start) / 1000);
  });
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true, svc: 'pricing' }));

app.get('/metrics', async (_req, res) => {
  try {
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (err) {
    res.status(500).end(err.message);
  }
});

app.post('/price', (req, res) => {
  const rid = req.requestId;
  const { subtotal } = req.body;
  const span = trace.getTracer('pricing').startSpan('pricing POST /price', {
    attributes: {
      'app.rid': rid,
      'http.method': req.method,
      'http.route': '/price',
      'app.service': 'pricing',
    },
  });
  const s = Number(subtotal);
  if (!Number.isFinite(s) || s < 0) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'invalid subtotal' });
    span.end();
    return res.status(400).json({ error: 'subtotal must be a non-negative number', rid });
  }
  const tax = Number((s * TAX_RATE).toFixed(2));
  const total = Number((s + tax).toFixed(2));
  console.log(JSON.stringify({ rid, subtotal: s, tax, total, svc: 'pricing' }));
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
  return res.json({ subtotal: s, taxRate: TAX_RATE, tax, total, rid });
});

function launchApp() {
  app.listen(PORT, () => console.log(JSON.stringify({ event: 'start', port: PORT, svc: 'pricing' })));
}

if (sdk && typeof sdk.start === 'function') {
  try {
    const started = sdk.start();
    if (started && typeof started.then === 'function') {
      started.then(() => launchApp()).catch(err => {
        console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'pricing', error: err && err.message }));
        process.exit(1);
      });
    } else {
      // sdk.start() did not return a Promise; proceed to launch
      launchApp();
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'pricing', error: err && err.message }));
    process.exit(1);
  }
} else {
  launchApp();
}