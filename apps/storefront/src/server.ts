import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import express from 'express';

/**
 * Static file server for the storefront. Same shape as the control panel:
 * no database, no credentials, no business logic. In production this is a CDN.
 *
 * Two clients, two apps, two ports, one API:
 *
 *   :3008  storefront      what a CUSTOMER sees
 *   :3007  control panel   what an OPERATOR sees
 *   :3000  api-gateway     the only thing either of them can talk to
 *
 * They share nothing but the API, which is exactly the point. The storefront
 * cannot see saga state, service health, or failure classes -- not because it
 * is forbidden, but because it never asks. A customer-facing client that
 * renders your internal state machine is a client that leaks your architecture
 * to the public.
 */
const PORT = Number.parseInt(process.env.PORT ?? '3008', 10);
const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://localhost:3000';

const app = express();
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

app.get('/config.js', (_req, res) => {
  res.type('application/javascript').send(
    `window.__CONFIG__ = ${JSON.stringify({ gatewayUrl: GATEWAY_URL })};\n`,
  );
});

app.use(express.static(publicDir, { index: 'index.html' }));

// Hash-based routing, so any unknown path still serves the shell.
app.use((_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

app.listen(PORT, () => {
  console.log(`storefront     →  http://localhost:${PORT}   (api: ${GATEWAY_URL})`);
});
