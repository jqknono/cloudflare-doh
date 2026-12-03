#!/usr/bin/env node
/**
 * Cloudflare DoH 部署脚本
 *
 * 用法:
 *   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account_id> node scripts/deploy.mjs
 *
 * 可选环境变量:
 *   WORKER_NAME   Worker 名称 (默认 cloudflare-doh)
 *   WAIT_FOR_TOKEN=1  若 token 尚未到生效时间，则等到生效时刻再自动部署
 *   DOMAIN_MAPPINGS  自定义路径映射 JSON 字符串
 *
 * 脚本会先校验 token 状态与权限，再执行部署，最后打印可用的 DoH 地址。
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const workerName = process.env.WORKER_NAME || 'cloudflare-doh';

function die(message, hint) {
	console.error('\n✗ ' + message);
	if (hint) console.error('  ' + hint);
	process.exit(1);
}

if (!token) die('缺少 CLOUDFLARE_API_TOKEN', '在 https://dash.cloudflare.com/profile/api-tokens 创建 token');
if (!accountId) die('缺少 CLOUDFLARE_ACCOUNT_ID', '在 Cloudflare 控制台右侧栏可找到 Account ID');

const wranglerArgs = [resolve(repoRoot, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--name', workerName, '--keep-vars'];
if (process.env.DOMAIN_MAPPINGS !== undefined) {
	try {
		const mappings = JSON.parse(process.env.DOMAIN_MAPPINGS);
		if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) {
			throw new Error('需要 JSON 映射对象');
		}
		for (const [prefix, mapping] of Object.entries(mappings)) {
			if (!prefix.startsWith('/') || typeof mapping?.targetDomain !== 'string' || !mapping.targetDomain) {
				throw new Error('需要路径前缀与 targetDomain: ' + prefix);
			}
			const paths = mapping.pathMapping;
			if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.values(paths).every((path) => typeof path === 'string')) {
				throw new Error('pathMapping 应为路径字符串映射: ' + prefix);
			}
			const upstream = new URL('https://' + mapping.targetDomain);
			if (upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash) {
				throw new Error('targetDomain 应只包含主机名与可选端口: ' + prefix);
			}
		}
		wranglerArgs.push('--var', 'DOMAIN_MAPPINGS:' + JSON.stringify(mappings));
	} catch (error) {
		die('DOMAIN_MAPPINGS 无效: ' + error.message);
	}
}

const API = 'https://api.cloudflare.com/client/v4';

async function api(path, options = {}) {
	const res = await fetch(API + path, {
		method: options.method || 'GET',
		headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
		body: options.body,
	});
	const body = await res.json().catch(() => ({}));
	return { ok: res.ok && body?.success === true, status: res.status, body };
}

function fmtError({ status, body }) {
	const errors = body?.errors || [];
	if (!errors.length) return 'HTTP ' + status;
	return errors.map((e) => '[' + e.code + '] ' + e.message).join('; ');
}

// 1. 校验 token 是否可用
console.log('→ 校验 API token ...');
let verifyPath = '/user/tokens/verify';
let verify = await api(verifyPath);
if (!verify.ok && (verify.body?.errors?.some((error) => error.code === 1000) || [401, 403].includes(verify.status))) {
	verifyPath = '/accounts/' + accountId + '/tokens/verify';
	verify = await api(verifyPath);
}
if (!verify.ok) die('token 校验失败: ' + fmtError(verify));
const validFrom = Date.parse(verify.body.result?.not_before);
if (validFrom > Date.now()) {
	if (process.env.WAIT_FOR_TOKEN !== '1') die('token 尚未生效', '生效时间 ' + verify.body.result.not_before + '；可设置 WAIT_FOR_TOKEN=1 等待');
	console.log('  等待 token 生效: ' + verify.body.result.not_before);
	while (Date.now() < validFrom + 1000) {
		await new Promise((r) => setTimeout(r, Math.min(86400000, validFrom + 1000 - Date.now())));
	}
	verify = await api(verifyPath);
	if (!verify.ok) die('等待后校验 token 失败: ' + fmtError(verify));
}
const info = verify.body.result;
if (Date.parse(info?.expires_on) <= Date.now()) die('token 已过期: ' + info.expires_on);
if (Date.parse(info?.not_before) > Date.now() || verify.body.messages?.some((m) => m.message?.includes('can not be used before'))) die('token 尚未生效');
if (info?.status !== 'active') die('token 状态异常: ' + (info?.status || '未知'));
console.log('  ✓ token 可用');

// 2. 确认能读到账户
console.log('→ 校验账户访问权限 ...');
const acct = await api('/accounts/' + accountId);
if (!acct.ok) {
	die('无法访问账户: ' + fmtError(acct), '请检查账户 ID 和 token 的账户权限');
}
console.log('  ✓ 账户: ' + (acct.body.result?.name || accountId));

// 2.5 确保账户有 workers.dev 子域（没有就无法发布到 *.workers.dev）
console.log('→ 检查 workers.dev 子域 ...');
const sub = await api('/accounts/' + accountId + '/workers/subdomain');
if (sub.ok && sub.body.result?.subdomain) {
	console.log('  ✓ 已有子域: ' + sub.body.result.subdomain + '.workers.dev');
} else if ([400, 404].includes(sub.status) && sub.body?.errors?.length && sub.body.errors.every((error) => error.code === 10007)) {
	const wanted = process.env.WORKERS_SUBDOMAIN || (workerName.replace(/[^a-z0-9-]/gi, '-').toLowerCase() + '-' + accountId.slice(0, 6));
	console.log('  ℹ 账户还没有 workers.dev 子域，尝试创建: ' + wanted);
	const created = await api('/accounts/' + accountId + '/workers/subdomain', {
		method: 'PUT',
		body: JSON.stringify({ subdomain: wanted }),
	});
	if (created.ok && created.body.result?.subdomain) {
		console.log('  ✓ 已创建子域: ' + created.body.result.subdomain + '.workers.dev');
	} else {
		die(
			'无法创建 workers.dev 子域: ' + fmtError(created),
			'在 https://dash.cloudflare.com/' + accountId + '/workers/onboarding 手动创建一次即可'
		);
	}
} else {
	die('查询 workers.dev 子域失败: ' + fmtError(sub));
}

// 3. 部署
console.log('→ 部署 Worker "' + workerName + '" ...');
const deploy = spawnSync(process.execPath, wranglerArgs, {
	cwd: repoRoot,
	encoding: 'utf8',
	stdio: ['ignore', 'pipe', 'pipe'],
});

const output = (deploy.stdout || '') + (deploy.stderr || '');
console.log(output.trimEnd());

if (deploy.status !== 0) {
	if (/Authentication error|10000/.test(output)) die('部署认证失败', '请检查 token 的有效期、账户范围及 Workers Scripts 写权限');
	die('部署失败 (exit ' + deploy.status + ')');
}

// 4. 打印可用地址
const urlMatch = output.match(/https:\/\/[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev/i);
if (urlMatch) {
	const base = urlMatch[0];
	console.log('\n✓ 部署成功\n');
	console.log('  首页:              ' + base + '/');
	console.log('  以下地址适用于默认映射。自定义部署以 DOMAIN_MAPPINGS 为准。');
	console.log('  Google JSON API:   ' + base + '/google/query-dns?name=example.com&type=A');
	console.log('  Google RFC 8484:   ' + base + '/google-rfc/query-dns');
	console.log('  Cloudflare DoH:    ' + base + '/cloudflare/query-dns');
	console.log('\n  浏览器/系统 DoH 设置请填: ' + base + '/google-rfc/query-dns 或 ' + base + '/cloudflare/query-dns');
	console.log('  默认路由验收: node scripts/verify-live.mjs ' + base);
} else {
	console.log('\n✓ 部署成功（未能在输出中解析 workers.dev 地址，请在 Cloudflare 控制台查看）');
}
