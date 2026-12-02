#!/usr/bin/env node
/**
 * 本地 DoH 服务 —— 直接复用 _worker.js，无需部署即可使用。
 *
 * 用法:
 *   node scripts/serve-local.mjs
 *   PORT=8787 HOST=127.0.0.1 node scripts/serve-local.mjs
 *
 * 若上游（dns.google / one.one.one.one）需要代理才能访问，再叠加：
 *   HTTPS_PROXY=http://127.0.0.1:7890 NODE_USE_ENV_PROXY=1 node scripts/serve-local.mjs
 *
 * 启动后可用地址（与部署到 Cloudflare 后完全一致的路径语义）:
 *   http://127.0.0.1:8787/google/query-dns?name=example.com&type=A
 *   http://127.0.0.1:8787/google-rfc/query-dns?dns=<base64url>
 *   http://127.0.0.1:8787/cloudflare/query-dns?dns=<base64url>
 */

import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import worker from '../_worker.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

function removeTransportHeaders(headers) {
	const connection = headers.get('connection') || '';
	for (const name of [...connection.split(','), 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'trailer', 'te', 'expect', 'content-length']) {
		if (name.trim()) headers.delete(name.trim());
	}
}

const server = http.createServer(async (req, res) => {
	const started = Date.now();
	try {
		// 把 Node 的 IncomingMessage 转成标准 Request
		const url = new URL(req.url || '/', 'http://' + (req.headers.host || HOST + ':' + PORT));
		const headers = new Headers();
		for (const [key, value] of Object.entries(req.headers)) {
			if (value === undefined) continue;
			if (Array.isArray(value)) for (const v of value) headers.append(key, v);
			else headers.set(key, value);
		}

		removeTransportHeaders(headers);
		headers.set('accept-encoding', 'gzip, deflate, br');
		const request = new Request(url, {
			method: req.method,
			headers,
			body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req,
			duplex: 'half',
		});

		const response = await worker.fetch(request, { DOMAIN_MAPPINGS: process.env.DOMAIN_MAPPINGS });

		res.statusCode = response.status;
		const responseHeaders = new Headers(response.headers);
		removeTransportHeaders(responseHeaders);
		// Node fetch delivers decompressed bytes for these upstream encodings.
		const codings = responseHeaders.get('content-encoding')?.toLowerCase().split(/\s*,\s*/);
		if (codings?.every((coding) => ['gzip', 'x-gzip', 'deflate', 'br'].includes(coding))) {
			responseHeaders.delete('content-encoding');
		}
		responseHeaders.forEach((value, key) => res.setHeader(key, value));
		if (response.body && req.method !== 'HEAD') {
			await pipeline(Readable.fromWeb(response.body), res);
		} else {
			res.end();
		}

		console.log(
			'  ' + req.method + ' ' + url.pathname +
			' \u2192 ' + response.status + ' (' + (Date.now() - started) + 'ms)'
		);
	} catch (error) {
		console.error('  \u2717 请求处理失败: ' + (error && error.stack ? error.stack : error));
		if (!res.headersSent) {
			res.statusCode = 500;
			res.setHeader('content-type', 'text/plain; charset=utf-8');
		}
		res.end('Internal Error: ' + (error && error.message ? error.message : String(error)));
	}
});

server.listen(PORT, HOST, () => {
	const port = server.address().port;
	console.log('');
	console.log('\u2713 本地 DoH 服务已启动: http://' + HOST + ':' + port);
	console.log('');
	console.log('  首页:              http://' + HOST + ':' + port + '/');
	console.log('  Google JSON API:   http://' + HOST + ':' + port + '/google/query-dns?name=example.com&type=A');
	console.log('  Google RFC 8484:   http://' + HOST + ':' + port + '/google-rfc/query-dns');
	console.log('  Cloudflare DoH:    http://' + HOST + ':' + port + '/cloudflare/query-dns');
	console.log('');
	if (!process.env.HTTPS_PROXY && !process.env.HTTP_PROXY) {
		console.log('  \u2139 未设置代理。若访问 dns.google 超时，请加:');
		console.log('     HTTPS_PROXY=http://127.0.0.1:7890 NODE_USE_ENV_PROXY=1 node scripts/serve-local.mjs');
		console.log('');
	}
	console.log('  按 Ctrl+C 停止');
	console.log('');
});
