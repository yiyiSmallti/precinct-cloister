#!/usr/bin/env node
// Manage user-level startup service for the Cloister desktop receiver (Windows / macOS / Linux).
// Never modifies startup items silently: install requires explicit user consent (interactive prompt or --yes).
import { mkdirSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const profilePattern = /^[A-Za-z0-9_-]{1,50}$/;
const conversationPattern = /^[A-Za-z0-9_.@:-]{1,200}$/;

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function windowsQuote(arg) {
  return /[\s"]/u.test(arg) ? '"' + String(arg).replace(/"/g, '\\"') + '"' : String(arg);
}

function systemdQuote(arg) {
  return '"' + String(arg).replace(/[\\"$`]/g, '\\$&') + '"';
}

export function describeServicePlan({
  profile = 'default',
  mode = 'inbox',
  conversation,
  projectId,
  installRoot = dirname(import.meta.dirname),
  nodePath = process.execPath,
  platform = process.platform,
  home = homedir()
} = {}) {
  if (!profilePattern.test(profile)) throw Error('Invalid profile name');
  if (!['inbox', 'agy'].includes(mode)) throw Error('Mode must be inbox or agy');
  if (mode === 'agy' && !conversationPattern.test(conversation ?? '')) {
    throw Error('agy service mode requires --conversation');
  }
  const root = resolve(installRoot);
  const env = {};
  let args;
  if (mode === 'agy') {
    args = [join(root, 'agent-channels', 'agy.mjs'), '--channel'];
    env.CLOISTER_INBOX_PROFILE = profile;
    env.CLOISTER_INBOX_CONVERSATION = conversation;
    if (projectId) env.CLOISTER_AGY_PROJECT_ID = projectId;
  } else {
    args = [join(root, 'agent-inbox', 'inbox.mjs'), 'run', '--profile', profile];
  }

  if (platform === 'win32') {
    const taskName = `CloisterAgentInbox-${profile}`;
    const commandLine = [nodePath, ...args].map(windowsQuote).join(' ');
    return {
      platform,
      kind: 'windows-scheduled-task',
      name: taskName,
      trigger: '用户登录时自动启动（当前用户权限 /RL LIMITED，无需管理员）',
      command: [nodePath, ...args],
      commandLine,
      env,
      targetPath: taskName
    };
  }
  if (platform === 'darwin') {
    const label = `com.cloister.agent-inbox.${profile}`;
    const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    return {
      platform,
      kind: 'macos-launch-agent',
      name: label,
      trigger: '用户登录时自动启动并保持常驻（LaunchAgent）',
      command: [nodePath, ...args],
      env,
      targetPath: plistPath
    };
  }
  const unitName = `cloister-agent-inbox-${profile}.service`;
  const unitPath = join(home, '.config', 'systemd', 'user', unitName);
  return {
    platform,
    kind: 'linux-systemd-user',
    name: unitName,
    trigger: '用户登录时自动启动并保持常驻（systemd --user）',
    command: [nodePath, ...args],
    env,
    targetPath: unitPath
  };
}

export function renderLaunchdPlist(plan) {
  const argsXml = plan.command.map(a => `    <string>${xmlEscape(a)}</string>`).join('\n');
  const envEntries = Object.entries(plan.env);
  const envXml = envEntries.length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries.map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n')}\n  </dict>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(plan.name)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
${envXml}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
`;
}

export function renderSystemdUnit(plan) {
  const execStart = plan.command.map(systemdQuote).join(' ');
  const envLines = Object.entries(plan.env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`).join('\n');
  return `[Unit]
Description=Cloister Agent Inbox (${plan.name})
After=network-online.target

[Service]
Type=simple
${envLines ? envLines + '\n' : ''}ExecStart=${execStart}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

export function buildWindowsTaskArgs(plan) {
  return ['/Create', '/TN', plan.name, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', plan.commandLine];
}

function runChecked(cmd, args, { allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { stdio: 'pipe', encoding: 'utf8' });
  if (!allowFail && res.status !== 0) {
    throw Error((res.stderr || res.stdout || `${cmd} exited with ${res.status}`).trim());
  }
  return res;
}

async function confirmConsent(plan, autoYes) {
  process.stdout.write(
    [
      '连廊收件端需要常驻后台轮询以持续接收派单通知。',
      '即将为当前用户添加系统启动项 / 后台服务：',
      `  服务类型: ${plan.kind}`,
      `  服务名称: ${plan.name}`,
      `  触发方式: ${plan.trigger}`,
      `  目标位置: ${plan.targetPath}`,
      `  启动命令: ${plan.command.join(' ')}`,
      ''
    ].join('\n')
  );
  if (autoYes) return true;
  if (!process.stdin.isTTY) {
    throw Error('添加系统启动项需要用户明确同意：请在交互终端确认，或在征得用户同意后追加 --yes');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('是否同意将上述启动项添加到当前用户的系统服务？(yes/no): ')).trim().toLowerCase();
    return answer === 'yes' || answer === 'y';
  } finally {
    rl.close();
  }
}

export async function installService(options) {
  const plan = describeServicePlan(options);
  const agreed = await confirmConsent(plan, Boolean(options.yes));
  if (!agreed) {
    process.stdout.write('已取消，未修改任何系统启动项。\n');
    return { installed: false, plan };
  }
  if (plan.platform === 'win32') {
    if (Object.keys(plan.env).length) {
      throw Error('Windows 启动项暂请使用 --mode inbox（通过 inbox.mjs bind-stdio 绑定 agy.mjs，无需在计划任务中传递环境变量）');
    }
    runChecked('schtasks.exe', buildWindowsTaskArgs(plan));
  } else if (plan.platform === 'darwin') {
    mkdirSync(dirname(plan.targetPath), { recursive: true, mode: 0o700 });
    writeFileSync(plan.targetPath, renderLaunchdPlist(plan), { mode: 0o644 });
    const domain = `gui/${process.getuid()}`;
    runChecked('launchctl', ['bootout', `${domain}/${plan.name}`], { allowFail: true });
    runChecked('launchctl', ['bootstrap', domain, plan.targetPath]);
  } else {
    mkdirSync(dirname(plan.targetPath), { recursive: true, mode: 0o700 });
    writeFileSync(plan.targetPath, renderSystemdUnit(plan), { mode: 0o644 });
    runChecked('systemctl', ['--user', 'daemon-reload']);
    runChecked('systemctl', ['--user', 'enable', '--now', plan.name]);
  }
  process.stdout.write(`已添加到当前用户的系统服务：${plan.name}\n`);
  return { installed: true, plan };
}

export function uninstallService(options) {
  const plan = describeServicePlan(options);
  if (plan.platform === 'win32') {
    runChecked('schtasks.exe', ['/Delete', '/TN', plan.name, '/F'], { allowFail: true });
  } else if (plan.platform === 'darwin') {
    runChecked('launchctl', ['bootout', `gui/${process.getuid()}/${plan.name}`], { allowFail: true });
    if (existsSync(plan.targetPath)) unlinkSync(plan.targetPath);
  } else {
    runChecked('systemctl', ['--user', 'disable', '--now', plan.name], { allowFail: true });
    if (existsSync(plan.targetPath)) unlinkSync(plan.targetPath);
    runChecked('systemctl', ['--user', 'daemon-reload'], { allowFail: true });
  }
  process.stdout.write(`已移除系统服务：${plan.name}\n`);
  return { removed: true, plan };
}

export function serviceStatus(options) {
  const plan = describeServicePlan(options);
  let active = false;
  if (plan.platform === 'win32') {
    active = runChecked('schtasks.exe', ['/Query', '/TN', plan.name], { allowFail: true }).status === 0;
  } else if (plan.platform === 'darwin') {
    active = runChecked('launchctl', ['print', `gui/${process.getuid()}/${plan.name}`], { allowFail: true }).status === 0;
  } else {
    active = runChecked('systemctl', ['--user', 'is-active', plan.name], { allowFail: true }).status === 0;
  }
  process.stdout.write(JSON.stringify({ name: plan.name, kind: plan.kind, targetPath: plan.targetPath, active }, null, 2) + '\n');
  return { active, plan };
}

if (import.meta.main) {
  const [action, ...rest] = process.argv.slice(2);
  const opts = { yes: false };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--yes') { opts.yes = true; continue; }
    if (!/^--(profile|mode|conversation|project-id)$/.test(rest[i]) || !rest[i + 1]) {
      process.stderr.write('Usage: node service.mjs <install|uninstall|status> --profile NAME [--mode inbox|agy] [--conversation ID] [--project-id ID] [--yes]\n');
      process.exit(64);
    }
    const key = rest[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    opts[key] = rest[++i];
  }
  try {
    if (action === 'install') await installService(opts);
    else if (action === 'uninstall') uninstallService(opts);
    else if (action === 'status') serviceStatus(opts);
    else {
      process.stderr.write('Usage: node service.mjs <install|uninstall|status> --profile NAME [--mode inbox|agy] [--conversation ID] [--project-id ID] [--yes]\n');
      process.exit(64);
    }
  } catch (error) {
    process.stderr.write((error?.message || 'Service operation failed') + '\n');
    process.exitCode = 1;
  }
}
