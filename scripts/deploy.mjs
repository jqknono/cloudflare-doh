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

const API = 'https://api.cloudflare.com/client/v4';

async function api(path, options = {}) {
	const res = await fetch(API + path, {
		method: options.method || 'GET',
		headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
		body: options.body,
	});
	const body = await res.json().catch(() => ({}));
	return { status: res.status, body };
}

function fmtError(body) {
	const errors = body?.errors || [];
	if (!errors.length) return 'HTTP ' + (body?.status ?? '?');
	return errors.map((e) => '[' + e.code + '] ' + e.message).join('; ');
}

// 1. 校验 token 是否可用
console.log('→ 校验 API token ...');
const verify = await api('/accounts/' + accountId + '/tokens/verify');
if (!verify.body?.success) {
	die('token 校验失败: ' + fmtError(verify.body), '请确认 token 与 Account ID 属于同一账户');
}
const info = verify.body.result;
const messages = (verify.body.messages || []).map((m) => m.message).join(' ');

if (messages.includes('can not be used before')) {
	if (!process.env.WAIT_FOR_TOKEN) {
		die(
			'token 尚未生效: ' + messages,
			'该 token 设置了开始时间 (not_before=' + info.not_before + ')，到时间后才能部署；' +
				'或设置 WAIT_FOR_TOKEN=1 让它自动等到生效再部署'
		);
	}
	const waitMs = new Date(info.not_before).getTime() - Date.now();
	if (waitMs > 0) {
		const minutes = Math.ceil(waitMs / 60000);
		console.log('  ⏳ token 将在 ' + info.not_before + ' 生效，等待约 ' + minutes + ' 分钟 ...');
		await new Promise((r) => setTimeout(r, waitMs + 60000));
		const recheck = await api('/accounts/' + accountId + '/tokens/verify');
		const reMessages = (recheck.body?.messages || []).map((m) => m.message).join(' ');
		if (reMessages.includes('can not be used before')) {
			die('等待结束后 token 仍未生效: ' + reMessages, '请检查系统时间是否准确');
		}
		console.log('  ✓ 等待结束，token 已生效');
	}
}
if (info.status !== 'active') {
	die('token 状态为 ' + info.status + '，不是 active');
}
console.log('  ✓ token 可用 (id=' + info.id + ', 过期时间 ' + info.expires_on + ')');

// 2. 确认能读到账户
console.log('→ 校验账户访问权限 ...');
const acct = await api('/accounts/' + accountId);
if (!acct.body?.success) {
	die('无法访问账户: ' + fmtError(acct.body), 'token 需要 "Account Settings: Read" 或相应账户权限');
}
console.log('  ✓ 账户: ' + (acct.body.result?.name || accountId));

// 2.5 确保账户有 workers.dev 子域（没有就无法发布到 *.workers.dev）
console.log('→ 检查 workers.dev 子域 ...');
const sub = await api('/accounts/' + accountId + '/workers/subdomain');
if (sub.body?.success && sub.body.result?.subdomain) {
	console.log('  ✓ 已有子域: ' + sub.body.result.subdomain + '.workers.dev');
} else {
	const wanted = process.env.WORKERS_SUBDOMAIN || (workerName.replace(/[^a-z0-9-]/gi, '-').toLowerCase() + '-' + accountId.slice(0, 6));
	console.log('  ℹ 账户还没有 workers.dev 子域，尝试创建: ' + wanted);
	const created = await api('/accounts/' + accountId + '/workers/subdomain', {
		method: 'PUT',
		body: JSON.stringify({ subdomain: wanted }),
	});
	if (created.body?.success && created.body.result?.subdomain) {
		console.log('  ✓ 已创建子域: ' + created.body.result.subdomain + '.workers.dev');
	} else {
		die(
			'无法创建 workers.dev 子域: ' + fmtError(created.body),
			'在 https://dash.cloudflare.com/' + accountId + '/workers/onboarding 手动创建一次即可'
		);
	}
}

// 3. 部署
console.log('→ 部署 Worker "' + workerName + '" ...');
const wranglerArgs = [
	resolve(repoRoot, 'node_modules/wrangler/bin/wrangler.js'),
	'deploy',
	'--name',
	workerName,
];
const env = { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
if (process.env.DOMAIN_MAPPINGS) env.DOMAIN_MAPPINGS = process.env.DOMAIN_MAPPINGS;

const deploy = spawnSync(process.execPath, wranglerArgs, {
	cwd: repoRoot,
	env,
	encoding: 'utf8',
	stdio: ['ignore', 'pipe', 'pipe'],
});

const output = (deploy.stdout || '') + (deploy.stderr || '');
console.log(output.trimEnd());

if (deploy.status !== 0) {
	if (/Authentication error|10000/.test(output)) {
		die('部署被拒绝：token 缺少 Workers Scripts 权限', '给 token 添加 "Account → Workers Scripts → Edit"');
	}
	die('部署失败 (exit ' + deploy.status + ')');
}

// 4. 打印可用地址
const urlMatch = output.match(/https:\/\/[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev/i);
if (urlMatch) {
	const base = urlMatch[0];
	console.log('\n✓ 部署成功\n');
	console.log('  首页:              ' + base + '/');
	console.log('  Google JSON API:   ' + base + '/google/query-dns?name=example.com&type=A');
	console.log('  Google RFC 8484:   ' + base + '/google-rfc/query-dns');
	console.log('  Cloudflare DoH:    ' + base + '/cloudflare/query-dns?name=example.com&type=A');
	console.log('\n  浏览器/系统 DoH 设置请填: ' + base + '/google-rfc/query-dns 或 ' + base + '/cloudflare/query-dns');
} else {
	console.log('\n✓ 部署成功（未能在输出中解析 workers.dev 地址，请在 Cloudflare 控制台查看）');
}
