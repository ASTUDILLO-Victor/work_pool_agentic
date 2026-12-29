// A git server for tests, in a process of its own: the harness runs git synchronously, which would
// leave a server inside the test's process unable to answer. It serves a bare repository over plain
// HTTP as files (git's "dumb" protocol) under a path, asks for a user and a token when given one, and
// keeps a line per request in a log, so a test can see what was asked and how it was signed.
//
//   node git-http-server.ts <bare repository> <path prefix> <log file> [<user> <token>]
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const [root, prefix, logFile, user, token] = process.argv.slice(2) as [string, string, string, string | undefined, string | undefined];
const expected = user !== undefined && token !== undefined ? `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` : null;

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const given = request.headers.authorization;
  fs.appendFileSync(logFile, `${JSON.stringify({ path: url.pathname, query: url.search, signed: given === undefined ? 'no' : given === expected ? 'yes' : 'wrong' })}\n`);
  if (expected !== null && given !== expected) {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
    return;
  }
  const file = path.resolve(root, `.${url.pathname.slice(prefix.length)}`);
  const inside = url.pathname.startsWith(prefix) && path.relative(root, file) !== '' && !path.relative(root, file).startsWith('..');
  if (request.method !== 'GET' || !inside || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(fs.readFileSync(file));
});

server.listen(0, '127.0.0.1', () => console.log(`listening ${(server.address() as AddressInfo).port}`));
