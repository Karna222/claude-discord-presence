// Run with: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { activityFor, buildCard, compact, modelName, projectFolder, Transcript, withoutOurHooks } from './presence.mjs';

const SCRIPT = path.join(import.meta.dirname, 'presence.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ccdp-'));
const wait = async (check, what, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const reply = (id, model, usage, extra = {}) => `${JSON.stringify({ type: 'assistant', message: { id, model, usage }, ...extra })}\n`;

test('text formatting', () => {
  assert.equal(modelName('claude-opus-5-6'), 'Opus 5.6');
  assert.equal(modelName('claude-opus-4-6[1m]'), 'Opus 4.6');
  assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelName('claude-sonnet-5'), 'Sonnet 5');
  assert.equal(modelName('claude-sonnet-4-20250514'), 'Sonnet 4');
  assert.equal(modelName('something-else'), '');
  assert.deepEqual([999, 1000, 48210, 999_990, 22_900_000, 1.2e9].map(compact), ['999', '1.0k', '48.2k', '1.0M', '22.9M', '1.2B']);
  assert.equal(projectFolder('/code/app/.claude/worktrees/fix-1'), 'app');
});

test('card matches the target layout', () => {
  const card = buildCard(
    { dir: '/code/my project', activity: 'Running a command', startedAt: 5, contextWindow: 200000 },
    { model: 'claude-opus-5-6', effort: 'xhigh', total: 22_900_000, context: 70_000 },
    { showProject: true, projectNames: {}, largeImage: 'claude' });
  assert.equal(card.details, 'Opus 5.6 xHigh · 22.9M tok · 35% ctx');
  assert.equal(card.state, 'my project · Running a command');
  assert.equal(card.timestamps.start, 5);
});

test('unknown context window leaves the percentage out', () => {
  const card = buildCard({ dir: '/a', activity: 'Idle', startedAt: 1 }, { model: 'claude-opus-5-6', total: 10, context: 9 }, { showProject: false });
  assert.equal(card.details, 'Opus 5.6 · 10 tok');
  assert.equal(card.state, 'Idle');
});

test('activity never includes command or file text', () => {
  const secret = 'SECRET-xyz';
  for (const tool_name of ['Bash', 'Edit', 'WebFetch', `mcp__${secret}__run`]) {
    const label = activityFor({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command: secret, file_path: secret } });
    assert.ok(label && !label.includes(secret));
  }
});

test('transcript: counts each reply once, tails appends, handles half-written lines', () => {
  const file = path.join(tmp(), 's.jsonl');
  const u = (output_tokens) => ({ input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70, output_tokens });
  fs.writeFileSync(file, reply('a', 'claude-opus-5-6', u(1), { effort: 'high' }) + reply('a', 'claude-opus-5-6', u(5), { effort: 'high' }));
  const t = new Transcript(file).update();
  assert.deepEqual([t.total, t.context, t.effort], [105, 100, 'high']);

  const next = reply('b', 'claude-sonnet-5-6', u(5), { note: 'é' });
  fs.appendFileSync(file, next.slice(0, 40));
  assert.equal(t.update().total, 105);
  fs.appendFileSync(file, next.slice(40));
  assert.deepEqual([t.update().total, t.model], [210, 'claude-sonnet-5-6']);

  // Subagents add tokens but don't change the main model or context.
  const sub = path.join(file.replace('.jsonl', ''), 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), reply('c', 'claude-haiku-5-5', { input_tokens: 1000, output_tokens: 0 }, { isSidechain: true }));
  assert.deepEqual([t.update().total, t.context, t.model], [1210, 100, 'claude-sonnet-5-6']);
});

test('install keeps other settings, is repeatable, and uninstall restores them', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  const original = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  fs.writeFileSync(file, JSON.stringify(original));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8' });
  assert.equal(run('install', 'nope').status, 1);
  for (let i = 0; i < 2; i++) assert.equal(run('install', '123456789012345678').status, 0);
  const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(installed.model, 'x');
  assert.equal(installed.hooks.Stop.length, 2);
  assert.equal(installed.hooks.PreToolUse.length, 1);
  assert.deepEqual(withoutOurHooks(installed), original);
  assert.equal(run('uninstall').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);

  fs.writeFileSync(file, '{ broken');
  assert.equal(run('install', '123456789012345678').status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('timer restarts on a prompt or reopen, not on tools, compaction or subagents', () => {
  const dir = tmp();
  const home = path.join(dir, 'discord-presence');
  const file = path.join(home, 'sessions', 's-1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Pretend a daemon is running so the hook doesn't start one.
  fs.writeFileSync(path.join(home, 'daemon.pid'), String(process.pid));
  const restarts = (event) => {
    fs.writeFileSync(file, JSON.stringify({ id: 's-1', startedAt: 1000, updatedAt: 1000 }));
    spawnSync(process.execPath, [SCRIPT, 'hook'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, input: JSON.stringify({ session_id: 's-1', ...event }) });
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(s.updatedAt > 1000, 'hook ran');
    return s.startedAt !== 1000;
  };
  assert.equal(restarts({ hook_event_name: 'UserPromptSubmit' }), true);
  assert.equal(restarts({ hook_event_name: 'SessionStart', source: 'resume' }), true);
  assert.equal(restarts({ hook_event_name: 'SessionStart', source: 'compact' }), false);
  assert.equal(restarts({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), false);
  assert.equal(restarts({ hook_event_name: 'Stop' }), false);
  assert.equal(restarts({ hook_event_name: 'UserPromptSubmit', agent_id: 'a' }), false);
});

test('end to end: hooks -> daemon -> Discord', { timeout: 60000 }, async (t) => {
  const dir = tmp();
  const socketPath = path.join(dir, 'ipc');
  const got = [];
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    let buf = Buffer.alloc(0);
    const send = (op, body) => {
      const json = Buffer.from(JSON.stringify(body)); const head = Buffer.alloc(8);
      head.writeInt32LE(op, 0); head.writeInt32LE(json.length, 4);
      socket.write(Buffer.concat([head, json]));
    };
    socket.on('error', () => {});
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8 && buf.length >= 8 + buf.readInt32LE(4)) {
        const op = buf.readInt32LE(0); const end = 8 + buf.readInt32LE(4);
        const body = JSON.parse(buf.subarray(8, end)); buf = buf.subarray(end);
        got.push({ op, body, at: Date.now() });
        if (op === 0) send(1, { cmd: 'DISPATCH', evt: 'READY', data: {} });
      }
    });
  }).listen(socketPath);

  const home = path.join(dir, 'discord-presence');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ clientId: '123456789012345678' }));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, reply('a', 'claude-opus-5-6', { input_tokens: 70000, output_tokens: 5000 }, { effort: 'xhigh' }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_PRESENCE_SOCKET: socketPath, CLAUDE_PROJECT_DIR: '/code/my project' };
  const fire = (hook_event_name, extra = {}) => {
    const r = spawnSync(process.execPath, [SCRIPT, 'hook'], { env, encoding: 'utf8',
      input: JSON.stringify({ session_id: 's-1', transcript_path: transcript, cwd: '/elsewhere', hook_event_name, ...extra }) });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  };
  const cards = () => got.filter((g) => g.op === 1).map((g) => g.body.args.activity);
  const pidFile = path.join(home, 'daemon.pid');
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(pidFile, 'utf8'))); } catch { /* already gone */ }
    for (const c of clients) c.destroy();
    server.close();
  });

  fire('SessionStart');
  fire('PreToolUse', { tool_name: 'Bash', model: 'claude-opus-5-6', effort: { level: 'xhigh' }, context_window: { context_window_size: 200000 } });
  const card = await wait(() => cards().find((c) => c?.state.includes('command')), 'the command card');
  assert.equal(got[0].body.client_id, '123456789012345678');
  assert.equal(card.details, 'Opus 5.6 xHigh · 75.0k tok · 35% ctx');
  assert.equal(card.state, 'my project · Running a command');
  assert.equal(card.name, 'Claude Code');

  // Discord restarts: the card must come back by itself.
  const before = got.length;
  for (const c of clients) c.destroy();
  await wait(() => got.slice(before).some((g) => g.op === 1 && g.body.args.activity), 'the card after a reconnect');

  // A burst of events must stay inside Discord's rate limit.
  for (const tool_name of ['Read', 'Edit', 'Bash', 'Grep']) fire('PreToolUse', { tool_name });
  await wait(() => cards().at(-1)?.state.endsWith('Searching code'), 'the last activity of the burst');

  fire('SessionEnd', { reason: 'other' });
  await wait(() => cards().at(-1) === undefined, 'the card to clear');

  const sends = got.slice(before).filter((g) => g.op === 1).map((g) => g.at);
  for (let i = 1; i < sends.length; i++) assert.ok(sends[i] - sends[i - 1] >= 3900, `updates ${sends[i] - sends[i - 1]} ms apart`);

  // Asking the daemon to stop clears its lock.
  process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGTERM');
  await wait(() => !fs.existsSync(pidFile), 'the daemon to exit');
});
