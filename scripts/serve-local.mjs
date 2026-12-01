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
import worker from '../_worker.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

const server = http.createServer(async (req, res) => {
	const started = Date.now();
	try {
		// 把 Node 的 IncomingMessage 转成标准 Request
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = chunks.length ? Buffer.concat(chunks) : undefined;

		const url = new URL(req.url || '/', 'http://' + (req.headers.host || HOST + ':' + PORT));
		const headers = new Headers();
		for (const [key, value] of Object.entries(req.headers)) {
			if (value === undefined) continue;
			if (Array.isArray(value)) for (const v of value) headers.append(key, v);
			else headers.set(key, value);
		}

		const request = new Request(url, {
			method: req.method,
			headers,
			body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
		});

		const response = await worker.fetch(request, {});

		res.statusCode = response.status;
		response.headers.forEach((value, key) => {
			// Node 自己会处理这些
			if (key === 'content-encoding' || key === 'transfer-encoding') return;
			res.setHeader(key, value);
		});
		const buf = Buffer.from(await response.arrayBuffer());
		res.end(buf);

		console.log(
			'  ' + req.method + ' ' + url.pathname + url.search.slice(0, 60) +
			' \u2192 ' + response.status + ' (' + buf.length + 'B, ' + (Date.now() - started) + 'ms)'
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
	console.log('');
	console.log('\u2713 本地 DoH 服务已启动: http://' + HOST + ':' + PORT);
	console.log('');
	console.log('  首页:              http://' + HOST + ':' + PORT + '/');
	console.log('  Google JSON API:   http://' + HOST + ':' + PORT + '/google/query-dns?name=example.com&type=A');
	console.log('  Google RFC 8484:   http://' + HOST + ':' + PORT + '/google-rfc/query-dns');
	console.log('  Cloudflare DoH:    http://' + HOST + ':' + PORT + '/cloudflare/query-dns');
	console.log('');
	if (!process.env.HTTPS_PROXY && !process.env.HTTP_PROXY) {
		console.log('  \u2139 未设置代理。若访问 dns.google 超时，请加:');
		console.log('     HTTPS_PROXY=http://127.0.0.1:7890 NODE_USE_ENV_PROXY=1 node scripts/serve-local.mjs');
		console.log('');
	}
	console.log('  按 Ctrl+C 停止');
	console.log('');
});
