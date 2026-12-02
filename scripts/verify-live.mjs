#!/usr/bin/env node
// With a URL, verify the deployed HTTP endpoint. Without one, exercise the local Worker with real upstreams.
import { isIPv4 } from 'node:net';
import dnsPacket from 'dns-packet';
import worker from '../_worker.js';

const endpoint = process.argv[2];
const base = new URL(endpoint ?? 'https://local-check.example');
if (!['https:', 'http:'].includes(base.protocol) || base.pathname !== '/' || base.search || base.hash || base.username || base.password) {
	throw new Error('请传入 Worker 的 HTTP(S) 根地址');
}
const name = 'example.com';
const query = dnsPacket.encode({ type: 'query', id: 0, flags: dnsPacket.RECURSION_DESIRED, questions: [{ name, type: 'A' }] });
let failures = 0;
let total = 0;

async function check(label, path, accept, validate, body) {
	total++;
	try {
		const headers = new Headers({ accept });
		if (body) headers.set('content-type', 'application/dns-message');
		const request = new Request(new URL(path, base), {
			method: body ? 'POST' : 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(15000),
		});
		const response = endpoint ? await fetch(request) : await worker.fetch(request, {});
		if (response.status !== 200) throw new Error('HTTP ' + response.status);
		const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
		if (!accept.split(', ').includes(type)) throw new Error('响应类型异常: ' + type);
		await validate(response);
		console.log('  ✓ ' + label);
	} catch (error) {
		failures++;
		console.error('  ✗ ' + label + ' — ' + error.message);
	}
}

function isQueryName(value) {
	return typeof value === 'string' && value.toLowerCase().replace(/\.$/, '') === name;
}

async function validateJson(response) {
	const json = await response.json();
	if (json.Status !== 0 || !json.Answer?.some((rr) => rr.type === 1 && isQueryName(rr.name) && isIPv4(rr.data))) {
		throw new Error('缺少 ' + name + ' 的有效 IPv4 应答');
	}
}

async function validateWire(response) {
	const packet = dnsPacket.decode(Buffer.from(await response.arrayBuffer()));
	const [question] = packet.questions;
	if (packet.type !== 'response' || packet.opcode !== 'QUERY' || packet.rcode !== 'NOERROR' || packet.flag_tc ||
		packet.id !== 0 || packet.questions.length !== 1 || question.type !== 'A' || question.class !== 'IN' ||
		!isQueryName(question.name) || !packet.answers.some((rr) => rr.type === 'A' && rr.class === 'IN' && isQueryName(rr.name) && isIPv4(rr.data))) {
		throw new Error('DNS 报文未成功回答 ' + name + ' 的 A 查询');
	}
}

console.log(endpoint ? '验证 HTTP 入口 ' + base.origin : '验证本地 Worker 到真实 DNS 上游的转发');
for (const prefix of ['google', 'ali', 'dnspod']) {
	await check(prefix + ' JSON', '/' + prefix + '/query-dns?name=' + name + '&type=A', 'application/dns-json, application/json', validateJson);
}
for (const prefix of ['google-rfc', 'cloudflare', 'ali-rfc', 'dnspod']) {
	await check(prefix + ' RFC 8484 GET', '/' + prefix + '/query-dns?dns=' + query.toString('base64url'), 'application/dns-message', validateWire);
}
await check('Google RFC 8484 POST', '/google-rfc/query-dns', 'application/dns-message', validateWire, query);
await check('未知路径返回当前站点首页', '/not-a-mapping', 'text/html', async (response) => {
	const html = await response.text();
	if (!html.includes(base.origin + '/google-rfc/query-dns')) throw new Error('首页缺少当前站点的 DoH 地址');
});
console.log(`通过 ${total - failures}/${total} 项验证`);
if (failures) process.exitCode = 1;
