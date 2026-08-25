import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import express from 'express';

/**
 * A static file server. That is all this is, and that is the point.
 *
 * In production this would be a CDN or an S3 bucket -- there would be no Node
 * process here at all. The client is not a service: it owns no data, holds no
 * credentials, makes no business decisions, and nothing else in the system
 * depends on it being up.
 *
 * It used to live inside api-gateway/public, which was convenient and wrong.
 * Serving a browser client is not the gateway's job, and mixing them meant the
 * repo's own layout contradicted the boundaries it was trying to teach.
 */
const PORT = Number.parseInt(process.env.PORT ?? '3007', 10);
const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://localhost:3000';

const app = express();
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Runtime configuration, injected rather than hardcoded in the bundle.
 *
 * The client must be told where the API is. Baking `localhost:3000` into app.js
 * would mean rebuilding the frontend to point it at a different environment --
 * the classic reason "it works locally" stops being true.
 */
app.get('/config.js', (_req, res) => {
  res.type('application/javascript').send(
    `window.__CONFIG__ = ${JSON.stringify({ gatewayUrl: GATEWAY_URL })};\n`,
  );
});

app.use(express.static(publicDir, { index: 'index.html' }));

app.listen(PORT, () => {
  console.log(`control-panel  →  http://localhost:${PORT}   (api: ${GATEWAY_URL})`);
});
