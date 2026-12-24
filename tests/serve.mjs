import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';

const root = new URL('../', import.meta.url);
const port = Number.parseInt(process.env.AIT_TEST_PORT ?? '8765', 10);
const harnessPath = '/tests/browser-harness.html';
const assets = new Set([harnessPath, '/index.js', '/style.css', '/manifest.json']);
const mimeTypes = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
};

const server = createServer(async (request, response) => {
    try {
        const { pathname } = new URL(request.url, 'http://localhost');
        if (!assets.has(pathname)) {
            response.writeHead(404).end('Not found');
            return;
        }

        const contents = await readFile(new URL(pathname.slice(1), root));
        response.writeHead(200, {
            'Content-Type': mimeTypes[extname(pathname)],
            'Cache-Control': 'no-store',
        });
        response.end(contents);
    } catch {
        response.writeHead(404).end('Not found');
    }
});

server.listen(port, '127.0.0.1', () => {
    console.log(`Test server: http://127.0.0.1:${server.address().port}${harnessPath}`);
});
