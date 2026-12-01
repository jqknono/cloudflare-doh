#!/usr/bin/env node
/**
 * 用真实上游验证 Worker 的转发逻辑（不需要部署）。
 *
 * 直接 import ./_worker.js，用真实 Request 调用它的 fetch，
 * 断言三种默认映射（Google JSON / Google RFC 8484 / Cloudflare DoH）都返回有效应答。
 *
 * 用法:
 *   node scripts/verify-live.mjs
 *   HTTPS_PROXY=http://127.0.0.1:7890 NODE_USE_ENV_PROXY=1 node scripts/verify-live.mjs
 *
 * 注意: 需要 Node 18+ (依赖全局 Request/Response/fetch)。
 */

import worker from '../_worker.js';

const HOST = 'doh-proxy.example.com';
const results = [];

function record(name, ok, detail) {
	results.push({ name, ok, detail });
	console.log((ok ? '  \u2713 ' : '  \u2717 ') + name + (detail ? '  \u2014 ' + detail : ''));
}

// 构造一个 1 字节最小合法 DNS 查询报文的 base64url（RFC 8484 GET 用）
function dnsQueryBase64Url(name) {
	const labels = name.split('.');
	const parts = [];
	// header: id=0, flags=0x0100(RD), qdcount=1, ancount=0, nscount=0, arcount=0
	parts.push(0x00, 0x00, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
	for (const label of labels) {
		parts.push(label.length, ...Buffer.from(label, 'ascii'));
	}
	parts.push(0x00, 0x00, 0x01, 0x00, 0x01); // QTYPE=A, QCLASS=IN
	return Buffer.from(parts).toString('base64url');
}

async function check(name, path, validate) {
	try {
		const res = await worker.fetch(
			new Request('https://' + HOST + path, {
				headers: { accept: 'application/dns-json, application/dns-message, application/json' },
			}),
			{}
		);
		const body = await validate(res);
		record(name, true, 'HTTP ' + res.status + (body ? ' \u00b7 ' + body : ''));
	} catch (error) {
		record(name, false, String(error && error.message ? error.message : error));
	}
}

console.log('\n\u2192 用真实上游验证转发逻辑 ...\n');

await check(
	'Google JSON (/google)',
	'/google/query-dns?name=example.com&type=A',
	async (res) => {
		const json = await res.json();
		if (!Array.isArray(json.Answer) || json.Answer.length === 0) {
			throw new Error('响应里没有 Answer 记录: ' + JSON.stringify(json).slice(0, 200));
		}
		return json.Answer[0].data;
	}
);

await check(
	'Google RFC 8484 (/google-rfc)',
	'/google-rfc/query-dns?dns=' + dnsQueryBase64Url('example.com'),
	async (res) => {
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.length < 12) throw new Error('应答过短，不是 DNS 报文: ' + buf.length + ' 字节');
		const ancount = buf.readUInt16BE(6);
		if (ancount === 0) throw new Error('应答里 ancount=0，没有解析结果');
		return 'wire ' + buf.length + ' 字节, ancount=' + ancount;
	}
);

await check(
	'Cloudflare DoH (/cloudflare)',
	'/cloudflare/query-dns?dns=' + dnsQueryBase64Url('example.com'),
	async (res) => {
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.length < 12) throw new Error('应答过短，不是 DNS 报文: ' + buf.length + ' 字节');
		const ancount = buf.readUInt16BE(6);
		if (ancount === 0) throw new Error('应答里 ancount=0，没有解析结果');
		return 'wire ' + buf.length + ' 字节, ancount=' + ancount;
	}
);

await check(
	'未知路径返回首页',
	'/not-a-mapping',
	async (res) => {
		const text = await res.text();
		if (!/text\/html/.test(res.headers.get('content-type') || '')) throw new Error('不是 HTML');
		if (!text.includes(HOST)) throw new Error('首页未替换为真实域名');
		return 'HTML 首页, 域名已替换';
	}
);

const failed = results.filter((r) => !r.ok);
console.log('');
if (failed.length) {
	console.log('\u2717 ' + failed.length + '/' + results.length + ' 项验证失败');
	process.exit(1);
}
console.log('\u2713 全部 ' + results.length + ' 项验证通过\n');
