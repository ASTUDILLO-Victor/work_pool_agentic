// Minimal HTTP API with the diagnostic endpoints the harness needs to verify a deployment:
// /health/live, /health/ready and /version (QA.txt section 6.2).
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { slugify } from './slugify.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const startedAt = new Date().toISOString();

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method !== 'GET') return send(response, 405, { error: 'only GET is supported' });

    switch (url.pathname) {
      case '/health/live':
        return send(response, 200, { status: 'live' });
      case '/health/ready':
        return send(response, 200, { status: 'ready' });
      case '/version':
        return send(response, 200, {
          application: 'demo-app',
          version,
          commit: process.env.APP_COMMIT ?? 'unknown',
          environment: process.env.APP_ENV ?? 'local',
          deployed_at: startedAt,
        });
      case '/api/slugify': {
        const text = url.searchParams.get('text');
        if (text === null || text.trim() === '') return send(response, 400, { error: 'the text parameter is required' });
        return send(response, 200, { slug: slugify(text) });
      }
      default:
        return send(response, 404, { error: 'not found' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createServer().listen(port, () => console.log(`demo-app listening on ${port}`));
}
