import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import dnsPacket from 'dns-packet';

const exec = promisify(execFile);
const cwd = new URL('../', import.meta.url);
const preload = (source) => 'data:text/javascript,' + encodeURIComponent(source);

async function listen(t, handler) {
	const server = http.createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
	return 'http://127.0.0.1:' + server.address().port;
}

test('本地入口完整转发分块 POST，并返回解压后的完整正文', { timeout: 15000 }, async (t) => {
	const query = dnsPacket.encode({ type: 'query', questions: [{ type: 'A', name: 'example.com' }] });
	const reply = 'upstream response '.repeat(100);
	let received;
	const upstream = await listen(t, async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		received = { body: Buffer.concat(chunks), method: req.method, path: req.url };
		const compressed = gzipSync(reply);
		res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': compressed.length });
		res.end(compressed);
	});
	const redirect = `const realFetch = fetch; globalThis.fetch = (req) => realFetch(new Request(${JSON.stringify(upstream)} + new URL(req.url).pathname, req));`;
	const child = spawn(process.execPath, ['--import', preload(redirect), 'scripts/serve-local.mjs'], {
		cwd, env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DOMAIN_MAPPINGS: JSON.stringify({
			'/custom': { targetDomain: 'resolver.example', pathMapping: { '/query-dns': '/dns-query' } },
		}) }, stdio: ['ignore', 'pipe', 'inherit'],
	});
	t.after(() => child.kill());
	const lines = createInterface({ input: child.stdout });
	let origin;
	for await (const line of lines) {
		origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
		if (origin) break;
	}
	assert.ok(origin);
	const response = await fetch(origin + '/custom/query-dns', {
		method: 'POST', body: new Blob([query]).stream(), duplex: 'half', headers: { 'content-type': 'application/dns-message' },
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-encoding'), null);
	assert.equal(await response.text(), reply);
	assert.deepEqual(received, { body: query, method: 'POST', path: '/dns-query' });
});

test('部署验收检查 HTTP 状态、内容类型、DNS 应答和实际访问地址', async (t) => {
	const question = { name: 'example.com', type: 'A' };
	const wire = dnsPacket.encode({ type: 'response', questions: [question], answers: [{ ...question, data: '192.0.2.1' }] });
	let binary = { status: 200, type: 'application/dns-message', body: wire };
	const origin = await listen(t, (req, res) => {
		if (req.url === '/not-a-mapping') {
			res.setHeader('content-type', 'text/html');
			res.end(origin + '/google-rfc/query-dns');
		} else if (req.url.includes('?name=')) {
			res.setHeader('content-type', 'application/dns-json');
			res.end(JSON.stringify({ Status: 0, Answer: [{ name: 'example.com.', type: 1, data: '192.0.2.1' }] }));
		} else {
			res.writeHead(binary.status, { 'content-type': binary.type });
			res.end(binary.body);
		}
	});
	const run = () => exec(process.execPath, ['scripts/verify-live.mjs', origin], { cwd });
	assert.match((await run()).stdout, /9\/9/);
	for (const [status, type, body, message] of [
		[502, 'text/plain', 'Bad Gateway upstream unavailable', /HTTP 502/],
		[200, 'text/html', 'upstream error page', /响应类型异常/],
		[200, 'application/dns-message', dnsPacket.encode({ type: 'query', questions: [question] }), /DNS 报文未成功回答/],
	]) {
		binary = { status, type, body };
		await assert.rejects(run, (error) => error.code === 1 && message.test(error.stderr));
	}
});

// Execute the deploy CLI with a simulated Cloudflare API and capture Wrangler arguments.
const deployMocks = preload(`
	import cp from 'node:child_process';
	import { syncBuiltinESMExports } from 'node:module';
	cp.spawnSync = (_node, args) => ({ status: 0, stdout: 'WRANGLER ' + JSON.stringify(args) });
	syncBuiltinESMExports();
	globalThis.fetch = async (url, options) => {
		const path = new URL(url).pathname;
		console.log(options.method, path);
		if (path === '/client/v4/user/tokens/verify' && process.env.TEST_TOKEN === 'account') {
			return Response.json({ success: false, errors: [{ code: 1000 }] }, { status: 400 });
		}
		if (path.endsWith('/tokens/verify')) {
			const expires_on = process.env.TEST_TOKEN === 'expired' ? '2000-01-01T00:00:00Z' : undefined;
			return Response.json({ success: true, result: { status: 'active', expires_on } });
		}
		if (path.endsWith('/subdomain')) {
			if (options.method === 'GET' && process.env.SUBDOMAIN_STATUS !== '200') {
				const status = Number(process.env.SUBDOMAIN_STATUS);
				return Response.json({ success: false, errors: [{ code: status === 404 ? 10007 : 10000 }] }, { status });
			}
			return Response.json({ success: true, result: { subdomain: 'test' } });
		}
		return Response.json({ success: true, result: { name: 'test' } });
	};`);

test('部署只在子域明确缺失时注册，自定义配置作为 binding 传给 Wrangler', async () => {
	const mappings = JSON.stringify({ '/test': { targetDomain: 'resolver.example:8443', pathMapping: {} } });
	const run = (status, token = 'user') => exec(process.execPath, ['--import', deployMocks, 'scripts/deploy.mjs'], {
		cwd, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: 'test', CLOUDFLARE_API_TOKEN: 'test', DOMAIN_MAPPINGS: mappings, SUBDOMAIN_STATUS: status, TEST_TOKEN: token },
	});
	await assert.rejects(() => run('200', 'expired'), (error) => error.code === 1 && /已过期/.test(error.stderr) && !error.stdout.includes('/workers/subdomain'));
	assert.match((await run('200', 'account')).stdout, /GET \/client\/v4\/accounts\/test\/tokens\/verify/);
	for (const status of ['403', '503']) {
		await assert.rejects(() => run(status), (error) => error.code === 1 && !/PUT |WRANGLER /.test(error.stdout));
	}
	for (const status of ['200', '404']) {
		const { stdout } = await run(status);
		assert.equal(stdout.includes('PUT /client/v4/accounts/test/workers/subdomain'), status === '404');
		const args = JSON.parse(stdout.match(/^WRANGLER (.+)$/m)[1]);
		assert.ok(args.includes('--keep-vars'));
		assert.equal(args[args.indexOf('--var') + 1], 'DOMAIN_MAPPINGS:' + mappings);
	}
});
