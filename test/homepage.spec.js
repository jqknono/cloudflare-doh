import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../_worker.js';

async function get(path, host = 'doh.example.workers.dev') {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new Request('https://' + host + path), env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('首页', () => {
	it('示例地址使用本次请求的域名，而不是占位域名', async () => {
		const html = await (await get('/', 'my-doh.workers.dev')).text();

		expect(html).toContain('https://my-doh.workers.dev/google/query-dns');
		expect(html).not.toContain('doh-proxy.example.com');
		expect(html).not.toContain('your-worker-domain.com');
	});

	it('自定义域名同样生效', async () => {
		const html = await (await get('/', 'dns.mydomain.com')).text();

		expect(html).toContain('https://dns.mydomain.com/google-rfc/query-dns');
	});

	it('未匹配路径返回的首页同样使用真实域名', async () => {
		const html = await (await get('/nope', 'my-doh.workers.dev')).text();

		expect(html).toContain('https://my-doh.workers.dev');
		expect(html).not.toContain('doh-proxy.example.com');
		expect(html).not.toContain('your-worker-domain.com');
	});
});
