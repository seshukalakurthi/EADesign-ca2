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

const PORT = Number(process.env.PORT) || 3003;

const STOCK = {
  'SKU-001': { name: 'Widget A', qty: 100, inStock: true },
  'SKU-002': { name: 'Widget B', qty: 0,   inStock: false },
  'SKU-003': { name: 'Widget C', qty: 25,  inStock: true },
};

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
    svc: 'inventory'
  }));
}
  next();
});

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const route = req.route && req.route.path ? req.route.path : req.path;
    const statusCode = String(res.statusCode);
    httpRequestsTotal.inc({ method: req.method, route, status_code: statusCode, svc: 'inventory' });
    httpRequestDurationSeconds.observe({ method: req.method, route, status_code: statusCode, svc: 'inventory' }, (Date.now() - start) / 1000);
  });
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true, svc: 'inventory' }));

app.get('/metrics', async (_req, res) => {
  try {
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (err) {
    res.status(500).end(err.message);
  }
});

app.get('/stock/:sku', (req, res) => {
  const rid = req.requestId;
  const { sku } = req.params;
  const span = trace.getTracer('inventory').startSpan('inventory GET /stock/:sku', {
    attributes: {
      'app.rid': rid,
      'http.method': req.method,
      'http.route': '/stock/:sku',
      'app.service': 'inventory',
      sku,
    },
  });
  const item = STOCK[sku];
  if (!item) {
    console.log(JSON.stringify({ rid, sku, found: false, svc: 'inventory' }));
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'sku not found' });
    span.end();
    return res.status(404).json({ error: 'sku not found', sku, rid });
  }
  console.log(JSON.stringify({ rid, sku, inStock: item.inStock, qty: item.qty, svc: 'inventory' }));
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
  return res.json({ sku, ...item, rid });
});

function launchApp() {
  app.listen(PORT, () => console.log(JSON.stringify({ event: 'start', port: PORT, svc: 'inventory' })));
}

if (sdk && typeof sdk.start === 'function') {
  try {
    const started = sdk.start();
    if (started && typeof started.then === 'function') {
      started.then(() => launchApp()).catch(err => {
        console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'inventory', error: err && err.message }));
        process.exit(1);
      });
    } else {
      launchApp();
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'inventory', error: err && err.message }));
    process.exit(1);
  }
} else {
  launchApp();
}