'use strict';
const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const client = require('prom-client');
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { trace, context, propagation, SpanStatusCode } = require('@opentelemetry/api');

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

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const route = req.route && req.route.path ? req.route.path : req.path;
    const statusCode = String(res.statusCode);
    httpRequestsTotal.inc({ method: req.method, route, status_code: statusCode, svc: 'checkout' });
    httpRequestDurationSeconds.observe({ method: req.method, route, status_code: statusCode, svc: 'checkout' }, (Date.now() - start) / 1000);
  });
  next();
});



const PORT = Number(process.env.PORT) || 3001;
const PRICING_URL = process.env.PRICING_URL || 'http://pricing-svc/price';
const INVENTORY_URL = process.env.INVENTORY_URL || 'http://inventory-svc/stock';
const DEP_TIMEOUT_MS = Number(process.env.DEP_TIMEOUT_MS) || 3000;

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres-svc',
  port: 5432,
  user: 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'shop',
  max: 5,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 3000,
});

function launchApp() {
  app.listen(PORT, () => {
    console.log(JSON.stringify({ event: 'start', port: PORT, svc: 'checkout' }));
    setTimeout(() => initDb(), 100);
  });
}

if (sdk && typeof sdk.start === 'function') {
  try {
    const started = sdk.start();
    if (started && typeof started.then === 'function') {
      started.then(() => {
        launchApp();
      }).catch(err => {
        console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'checkout', error: err && err.message }));
        process.exit(1);
      });
    } else {
      launchApp();
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'otel_start_fail', svc: 'checkout', error: err && err.message }));
    process.exit(1);
  }
} else {
  launchApp();
}

async function initDb() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS checkout_audit (
        id SERIAL PRIMARY KEY,
        rid TEXT NOT NULL,
        sku TEXT,
        qty INT,
        subtotal NUMERIC(10,2),
        total NUMERIC(10,2),
        status TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    console.log(JSON.stringify({ event: 'db_init_ok', svc: 'checkout' }));
  } catch (err) {
    console.error(JSON.stringify({ event: 'db_init_fail', error: err.message, svc: 'checkout' }));
  }
}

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
    svc: 'checkout'
  }));
}
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true, svc: 'checkout' }));

async function fetchWithTimeout(url, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: controller.signal });
    clearTimeout(timer);
    return r;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

app.post('/checkout', async (req, res) => {
  const rid = req.requestId;
  const { sku = 'UNKNOWN', qty = 1, subtotal = 0 } = req.body;
  const tracer = trace.getTracer('checkout');
  const span = tracer.startSpan('checkout POST /checkout', {
    attributes: {
      'app.rid': rid,
      'http.method': req.method,
      'http.route': '/checkout',
      'app.service': 'checkout',
      sku,
      qty,
    },
  });

  if (!Number.isFinite(Number(subtotal)) || Number(subtotal) < 0) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'invalid subtotal' });
    span.end();
    return res.status(400).json({ error: 'subtotal must be a non-negative number', rid });
  }

  const headers = { 'Content-Type': 'application/json', 'X-Request-Id': rid };
  const spanContext = trace.setSpan(context.active(), span);
  propagation.inject(spanContext, headers);

  let pricingResult, inventoryResult;
  try {
    const [pRes, iRes] = await Promise.all([
      tracer.startActiveSpan('checkout -> pricing', async childSpan => {
        try {
          const response = await fetchWithTimeout(PRICING_URL, { method: 'POST', headers, body: JSON.stringify({ subtotal }) }, DEP_TIMEOUT_MS);
          childSpan.setAttribute('http.status_code', response.status);
          return response;
        } catch (err) {
          childSpan.recordException(err);
          childSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
          throw err;
        } finally {
          childSpan.end();
        }
      }),
      tracer.startActiveSpan('checkout -> inventory', async childSpan => {
        try {
          const response = await fetchWithTimeout(`${INVENTORY_URL}/${encodeURIComponent(sku)}`, { method: 'GET', headers }, DEP_TIMEOUT_MS);
          childSpan.setAttribute('http.status_code', response.status);
          return response;
        } catch (err) {
          childSpan.recordException(err);
          childSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
          throw err;
        } finally {
          childSpan.end();
        }
      }),
    ]);

    if (!pRes.ok) {
      const err = await pRes.json().catch(() => ({}));
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'pricing service error' });
      span.end();
      return res.status(502).json({ error: 'pricing service error', detail: err, rid });
    }
    if (!iRes.ok) {
      const err = await iRes.json().catch(() => ({}));
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'inventory service error' });
      span.end();
      return res.status(iRes.status === 404 ? 404 : 502).json({ error: 'inventory service error', detail: err, rid });
    }

    pricingResult = await pRes.json();
    inventoryResult = await iRes.json();
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    console.error(JSON.stringify({ rid, error: err.message, timeout: isTimeout, svc: 'checkout' }));
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    span.end();
    return res.status(isTimeout ? 504 : 502).json({
      error: isTimeout ? 'dependency timeout' : 'dependency unavailable', rid,
    });
  }

  if (!inventoryResult.inStock) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'item out of stock' });
    span.end();
    return res.status(409).json({ error: 'item out of stock', sku, rid });
  }

  const total = pricingResult.total;

  console.log(JSON.stringify({ rid, event: 'db_write_start', target: 'postgres', svc: 'checkout' }));
  try {
    await tracer.startActiveSpan('checkout -> postgres', async dbSpan => {
      try {
        await pool.query(
          'INSERT INTO checkout_audit(rid,sku,qty,subtotal,total,status) VALUES($1,$2,$3,$4,$5,$6)',
          [rid, sku, qty, subtotal, total, 'completed']
        );
        dbSpan.setStatus({ code: SpanStatusCode.OK });
      } catch (err) {
        dbSpan.recordException(err);
        dbSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      } finally {
        dbSpan.end();
      }
    });
    console.log(JSON.stringify({ rid, event: 'db_write_ok', target: 'postgres', svc: 'checkout' }));
  } catch (err) {
    console.error(JSON.stringify({ rid, event: 'db_write_fail', target: 'postgres', error: err.message, svc: 'checkout' }));
  }

  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
  return res.json({ rid, sku, qty, pricing: pricingResult, inventory: inventoryResult, total, status: 'completed' });
});

app.get('/metrics', async (_req, res) => {
  try {
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (err) {
    res.status(500).end(err.message);
  }
});