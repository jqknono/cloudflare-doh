import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../_worker.js';

/**
 * 这些测试覆盖转发语义的边界：host 头、请求体、上游故障与路径匹配。
 * 核心转发规则见 test/index.spec.js。
 */
async function forward(requestUrl, init = {}) {
	const fetchSpy = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValue(new Response('ok', { status: 200 }));
	const request = new Request(requestUrl, init);
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return { response, fetchSpy };
}

describe('请求头处理', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('不把代理自身的 host 头转发给上游', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google/query-dns?name=example.com', {
			headers: { host: 'proxy.example.com', accept: 'application/dns-json', cookie: 'test=1', authorization: 'Bearer test' },
		});

		const forwarded = fetchSpy.mock.calls[0][0];
		expect(forwarded.headers.get('host')).toBeNull();
		expect(forwarded.headers.get('cookie')).toBeNull();
		expect(forwarded.headers.get('authorization')).toBeNull();
		expect(forwarded.headers.get('accept')).toBe('application/dns-json');
	});

	it('保留客户端的 accept 头以区分 JSON 与 RFC 8484', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google-rfc/query-dns', {
			headers: { accept: 'application/dns-message' },
		});

		expect(fetchSpy.mock.calls[0][0].headers.get('accept')).toBe('application/dns-message');
	});
});

describe('请求体转发', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('POST 的二进制 DNS 报文完整转发', async () => {
		const payload = new Uint8Array([0, 1, 2, 3, 4, 5]);
		const { fetchSpy } = await forward('https://proxy.example.com/google-rfc/query-dns', {
			method: 'POST',
			headers: { 'content-type': 'application/dns-message' },
			body: payload,
		});

		const forwarded = fetchSpy.mock.calls[0][0];
		expect(forwarded.method).toBe('POST');
		expect(forwarded.headers.get('content-type')).toBe('application/dns-message');
		expect(Array.from(new Uint8Array(await forwarded.arrayBuffer()))).toEqual([...payload]);
	});

	it('GET 请求不携带 body', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google/query-dns?name=example.com');

		expect(fetchSpy.mock.calls[0][0].body).toBeNull();
	});
});

describe('路径匹配', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('最长前缀优先，/google-rfc 不会被 /google 截获', async () => {
		const { fetchSpy } = await forward(
			'https://proxy.example.com/google-rfc/query-dns?dns=AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE'
		);

		expect(fetchSpy.mock.calls[0][0].url).toBe(
			'https://dns.google/dns-query?dns=AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE'
		);
	});

	it('根路径返回首页而不是转发', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('text/html');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('未匹配的路径返回首页', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/unknown/path');

		expect(response.status).toBe(200);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('只匹配完整路径段', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/aliases');
		expect(response.headers.get('content-type')).toContain('text/html');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('保留自定义上游的端口、认证、路径和查询参数', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
		const request = new Request('https://proxy.example.com/custom/query-dns?name=example.com', {
			headers: { authorization: 'Bearer test' },
		});
		await worker.fetch(request, { DOMAIN_MAPPINGS: {
			'/custom/': { targetDomain: 'resolver.example:8443', pathMapping: { 'query-dns': '/resolve' } },
		} });
		const forwarded = fetchSpy.mock.calls[0][0];
		expect(forwarded.url).toBe('https://resolver.example:8443/resolve?name=example.com');
		expect(forwarded.headers.get('authorization')).toBe('Bearer test');
	});
});

describe('上游故障', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('上游 fetch 抛错时返回 502 而不是 500', async () => {
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network unreachable'));
		const request = new Request('https://proxy.example.com/google/query-dns?name=example.com');
		const ctx = createExecutionContext();

		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(502);
		expect(await response.text()).toContain('dns.google');
	});
});
