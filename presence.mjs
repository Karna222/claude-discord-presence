#!/usr/bin/env node
// Claude Code -> Discord Rich Presence. One file, no dependencies.
//
//   Claude Code --hook JSON on stdin--> `presence.mjs hook` --> sessions/<id>.json
//   `presence.mjs daemon` reads those files + the transcript --> Discord's local socket
//
// The only thing it talks to is the Discord app on this computer.
// Commands: install <application-id> | uninstall | status | preview

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const HOME = path.join(CLAUDE, 'discord-presence');
const SESSIONS = path.join(HOME, 'sessions');
const CONFIG = path.join(HOME, 'config.json');
const LOCK = path.join(HOME, 'daemon.pid');
const LOG = path.join(HOME, 'daemon.log');
const SCRIPT = path.join(HOME, 'presence.mjs');
const SETTINGS = path.join(CLAUDE, 'settings.json');

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'Notification', 'PreCompact', 'Stop', 'SessionEnd'];

const DEFAULTS = {
  clientId: '',
  displayName: 'Claude Code',      // shown after "Playing"; '' uses the Discord application's own name
  largeImage: 'claude',            // name of the Rich Presence art asset you uploaded
  showProject: true,
  projectNames: {},                // { "folder-name": "Name to show" }
  hiddenProjects: [],              // folder names that never appear on Discord
  idleMinutes: 10,                 // clear the card after this long idle
};

const TICK_MS = 2000;
const SEND_GAP_MS = 4000;          // Discord allows about 5 updates per 20 s
const LOCK_STALE_MS = 15000;
const BUSY_TIMEOUT_MS = 60 * 60e3; // only used when Claude's own session record is missing
const EXIT_AFTER_MS = 2 * 60e3;    // daemon quits when nothing is showing; the next hook restarts it

// ---------- small helpers ----------

const readJSON = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const loadConfig = () => ({ ...DEFAULTS, ...readJSON(CONFIG, {}) });

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function log(message) {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 200_000) fs.truncateSync(LOG);
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`);
  } catch { /* logging must never break anything */ }
}

// ---------- turning data into card text ----------

export function modelName(id = '') {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?![\d])/.exec(id);
  if (!m) return '';
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xHigh', max: 'Max' };

export function compact(n) {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) {
    // 999_950 would round to "1000.0k", so step up a unit just before that.
    if (n >= size * 0.99995) return `${(n / size).toFixed(1)}${unit}`;
  }
  return String(n);
}

// Categories only: commands, file names, searches and URLs never reach the card.
const TOOLS = {
  Bash: 'Running a command', PowerShell: 'Running a command', Monitor: 'Running a command',
  Edit: 'Editing files', Write: 'Editing files', MultiEdit: 'Editing files', NotebookEdit: 'Editing files',
  Read: 'Reading files', Grep: 'Searching code', Glob: 'Searching code',
  WebSearch: 'Searching the web', WebFetch: 'Reading the web',
  Agent: 'Running subagents', Task: 'Running subagents',
  AskUserQuestion: 'Waiting for input', ExitPlanMode: 'Waiting for input',
  EnterPlanMode: 'Planning', TodoWrite: 'Planning',
};

export function activityFor(event) {
  switch (event.hook_event_name) {
    case 'SessionStart': return 'Idle';
    case 'UserPromptSubmit': case 'PostToolUse': return 'Thinking';
    case 'PreToolUse': return TOOLS[event.tool_name] || 'Using a tool';
    case 'PreCompact': return 'Compacting context';
    case 'Stop': return 'Idle';
    case 'Notification':
      if (event.notification_type === 'permission_prompt') return 'Waiting for approval';
      if (event.notification_type === 'idle_prompt') return 'Idle';
      if (/^(elicitation(_url)?_dialog|agent_needs_input)$/.test(event.notification_type)) return 'Waiting for input';
  }
  return null;
}

export function projectFolder(dir = '') {
  // A worktree belongs to the project it was made from.
  const root = dir.split(`${path.sep}.claude${path.sep}worktrees${path.sep}`)[0];
  if (root.includes(`${path.sep}scratch-workspaces${path.sep}`)) return 'scratch';
  return path.basename(root);
}

export function buildCard(session, usage, config) {
  const model = usage.model || session.model || '';
  const effort = EFFORT[usage.effort || session.effort] || '';
  // The window size comes from Claude Code. If it isn't known, leave the % out instead of guessing.
  const windowSize = session.contextWindow || (/\[1m\]/.test(session.model || '') ? 1e6 : 0);
  const line1 = [
    [modelName(model), effort].filter(Boolean).join(' '),
    usage.total ? `${compact(usage.total)} tok` : '',
    windowSize && usage.context ? `${Math.min(100, Math.round(usage.context * 100 / windowSize))}% ctx` : '',
  ].filter(Boolean).join(' · ');

  const folder = projectFolder(session.dir);
  const project = config.showProject ? (config.projectNames[folder] || folder) : '';
  const line2 = [project, session.activity].filter(Boolean).join(' · ');

  const fit = (s) => (s.length > 128 ? `${s.slice(0, 127)}…` : s);
  const card = {
    type: 0,
    details: fit(line1 || 'Starting up'),
    state: fit(line2),
    timestamps: { start: session.startedAt },
    instance: false,
  };
  if (config.displayName) card.name = config.displayName;
  if (config.largeImage) card.assets = { large_image: config.largeImage, large_text: 'Claude Code' };
  return card;
}

// ---------- token usage from the transcript ----------

// Reads only what was appended since last time; transcripts can be tens of MB.
export class Transcript {
  constructor(file) {
    this.file = file;
    this.files = new Map();     // path -> { offset, rest }
    this.perMessage = new Map(); // one reply spans several lines, so count each message id once
    this.total = 0;
    this.context = 0;
    this.model = '';
    this.effort = '';
  }

  update() {
    if (!this.file) return this;
    this.#tail(this.file, true);
    const sub = path.join(this.file.replace(/\.jsonl$/, ''), 'subagents');
    try {
      for (const name of fs.readdirSync(sub, { recursive: true })) {
        if (name.endsWith('.jsonl')) this.#tail(path.join(sub, name), false);
      }
    } catch { /* no subagents */ }
    return this;
  }

  #tail(file, isMain) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch { return; }
    try {
      const at = this.files.get(file) || { offset: 0, rest: Buffer.alloc(0) };
      this.files.set(file, at);
      if (fs.fstatSync(fd).size < at.offset) { at.offset = 0; at.rest = Buffer.alloc(0); }
      const chunk = Buffer.allocUnsafe(1 << 20);
      for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, at.offset)) > 0;) {
        at.offset += n;
        const data = Buffer.concat([at.rest, chunk.subarray(0, n)]);
        let start = 0;
        for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
          const line = data.subarray(start, end);
          if (line.includes('"usage"')) this.#line(line.toString('utf8'), isMain);
        }
        at.rest = Buffer.from(data.subarray(start));
      }
    } finally { fs.closeSync(fd); }
  }

  #line(text, isMain) {
    let entry;
    try { entry = JSON.parse(text); } catch { return; }
    const { message } = entry;
    const usage = entry.type === 'assistant' && message?.usage;
    if (!usage || message.model === '<synthetic>') return;
    const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
      + (usage.cache_read_input_tokens || 0);
    const tokens = input + (usage.output_tokens || 0);
    const id = message.id || entry.uuid;
    this.total += tokens - (this.perMessage.get(id) || 0);
    this.perMessage.set(id, tokens);
    if (isMain && !entry.isSidechain) {
      this.context = input;
      this.model = message.model || this.model;
      this.effort = entry.effort || this.effort;
    }
  }
}

// ---------- hook: record one event, make sure the daemon is up ----------

function hook() {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const id = event.session_id;
  if (!/^[\w-]+$/.test(id || '')) return;
  fs.mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
  const file = path.join(SESSIONS, `${id}.json`);
  if (event.hook_event_name === 'SessionEnd') { fs.rmSync(file, { force: true }); return; }

  const old = readJSON(file, {});
  // The timer counts from the latest prompt, or from reopening the session.
  // Compacting also fires SessionStart, but in the middle of a task, so it doesn't count.
  const restart = !event.agent_id && (event.hook_event_name === 'UserPromptSubmit'
    || (event.hook_event_name === 'SessionStart' && event.source !== 'compact'));
  const next = {
    ...old,
    id,
    startedAt: (!restart && old.startedAt) || Date.now(),
    updatedAt: Date.now(),
    // The project folder stays put even when Claude runs `cd`.
    dir: process.env.CLAUDE_PROJECT_DIR || old.dir || event.cwd,
    transcript: event.transcript_path || old.transcript,
    activity: activityFor(event) || old.activity || 'Idle',
  };
  // A subagent can run on another model, so only the main conversation sets these.
  if (!event.agent_id) {
    if (typeof event.model === 'string') next.model = event.model;
    if (event.effort?.level) next.effort = event.effort.level;
    if (event.context_window?.context_window_size) next.contextWindow = event.context_window.context_window_size;
  }
  writeAtomic(file, JSON.stringify(next));
  ensureDaemon();
}

function daemonPid() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    return Date.now() - fs.statSync(LOCK).mtimeMs < LOCK_STALE_MS && isAlive(pid) ? pid : 0;
  } catch { return 0; }
}

function ensureDaemon() {
  if (daemonPid()) return;
  // Pass on only what the daemon needs, not the session's whole environment.
  const env = {};
  for (const k of ['HOME', 'PATH', 'TMPDIR', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PRESENCE_SOCKET']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'daemon'],
    { detached: true, stdio: 'ignore', cwd: HOME, env }).unref();
}

// ---------- choosing what to show ----------

// Claude Code keeps sessions/<pid>.json while a session is open. It's undocumented,
// so it only refines the picture and everything still works without it.
function claudeRecords() {
  const found = new Map();
  try {
    for (const name of fs.readdirSync(path.join(CLAUDE, 'sessions'))) {
      if (!/^\d+\.json$/.test(name)) continue;
      const r = readJSON(path.join(CLAUDE, 'sessions', name));
      if (r?.sessionId && isAlive(r.pid)) found.set(r.sessionId, r);
    }
  } catch { /* folder missing */ }
  return found;
}

const seenRecords = new Set();

function pickSession(config, now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(SESSIONS).filter((n) => n.endsWith('.json')); } catch { /* none yet */ }
  const records = claudeRecords();
  const live = [];
  for (const name of names) {
    const file = path.join(SESSIONS, name);
    const s = readJSON(file);
    if (!s) continue;
    if (now - s.updatedAt > 7 * 86400e3) { fs.rmSync(file, { force: true }); continue; }
    if (config.hiddenProjects.includes(projectFolder(s.dir))) continue;

    const record = records.get(s.id);
    if (record) seenRecords.add(s.id);
    else if (seenRecords.has(s.id)) continue; // was open, now closed or crashed

    // Pressing Esc fires no hook, but the record does flip to idle.
    if (record?.status === 'idle' && record.statusUpdatedAt > s.updatedAt) {
      s.activity = 'Idle';
      s.updatedAt = record.statusUpdatedAt;
    }
    const age = now - s.updatedAt;
    const limit = s.activity === 'Idle' ? config.idleMinutes * 60e3 : record ? Infinity : BUSY_TIMEOUT_MS;
    if (age < limit) live.push(s);
  }
  // Working sessions first, then the most recent one.
  live.sort((a, b) => (a.activity === 'Idle') - (b.activity === 'Idle') || b.updatedAt - a.updatedAt);
  return live[0] || null;
}

// ---------- Discord's local socket ----------

function discordSockets() {
  if (process.env.CLAUDE_PRESENCE_SOCKET) return [process.env.CLAUDE_PRESENCE_SOCKET];
  if (process.platform === 'win32') return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
  const dirs = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, os.tmpdir(), '/tmp'];
  if (process.platform === 'darwin') {
    try { dirs.unshift(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()); } catch { /* use the rest */ }
  }
  return [...new Set(dirs.filter(Boolean).map((d) => path.resolve(d)))]
    .flatMap((d) => Array.from({ length: 10 }, (_, i) => path.join(d, `discord-ipc-${i}`)))
    .filter((p) => fs.existsSync(p));
}

const frame = (op, body) => {
  const json = Buffer.from(JSON.stringify(body));
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(json.length, 4);
  return Buffer.concat([head, json]);
};

class Discord {
  constructor(clientId) { this.clientId = clientId; this.ready = false; this.socket = null; this.busy = false; }

  async connect() {
    if (this.socket || this.busy) return;
    this.busy = true;
    try {
      for (const file of discordSockets()) if (await this.#open(file)) return;
    } finally { this.busy = false; }
  }

  #open(file) {
    return new Promise((resolve) => {
      const socket = net.createConnection(file);
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => socket.destroy(), 5000);
      socket.on('connect', () => socket.write(frame(0, { v: 1, client_id: this.clientId })));
      socket.on('data', (data) => {
        buffer = Buffer.concat([buffer, data]);
        while (buffer.length >= 8 && buffer.length >= 8 + buffer.readInt32LE(4)) {
          const op = buffer.readInt32LE(0);
          const end = 8 + buffer.readInt32LE(4);
          let body = {};
          try { body = JSON.parse(buffer.subarray(8, end).toString('utf8')); } catch { /* ignore */ }
          buffer = buffer.subarray(end);
          if (op === 3) socket.write(frame(4, body));
          else if (op === 2) { log(`Discord refused the connection: ${body.message || body.code}`); socket.destroy(); }
          else if (body.evt === 'READY') {
            clearTimeout(timer);
            this.socket = socket; this.ready = true;
            log('connected to Discord');
            resolve(true);
          } else if (body.evt === 'ERROR') log(`Discord error: ${body.data?.message}`);
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        if (this.socket === socket) { this.socket = null; this.ready = false; log('disconnected from Discord'); }
        resolve(false);
      });
    });
  }

  setActivity(activity) {
    this.socket.write(frame(1, {
      cmd: 'SET_ACTIVITY', nonce: randomUUID(),
      args: { pid: process.pid, ...(activity && { activity }) },
    }));
  }

  close() { this.socket?.end(); }
}

// ---------- daemon ----------

async function daemon() {
  fs.mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
  if (daemonPid()) return;
  fs.writeFileSync(LOCK, String(process.pid));

  const discord = new Discord(loadConfig().clientId);
  const transcripts = new Map();
  let sent = null;       // JSON of what Discord is showing now; null = not sent on this connection
  let sentAt = 0;
  let lastVisible = Date.now();

  const stop = () => {
    if (discord.ready) { discord.setActivity(null); discord.close(); }
    try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK); } catch { /* gone */ }
    setTimeout(() => process.exit(0), 200);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  for (;;) {
    // Newest daemon wins: if the lock names someone else (or was removed), leave.
    let owner = 0;
    try { owner = Number(fs.readFileSync(LOCK, 'utf8')); } catch { /* removed */ }
    if (owner !== process.pid) return stop();
    fs.utimesSync(LOCK, new Date(), new Date());

    try {
      const now = Date.now();
      const config = loadConfig();
      const session = pickSession(config, now);
      if (session) lastVisible = now;
      else if (now - lastVisible > EXIT_AFTER_MS) return stop();

      if (!discord.ready) { sent = null; if (session) await discord.connect(); }
      if (discord.ready && now - sentAt >= SEND_GAP_MS) {
        let card = null;
        if (session) {
          for (const id of transcripts.keys()) if (id !== session.id) transcripts.delete(id);
          let t = transcripts.get(session.id);
          if (!t || t.file !== session.transcript) transcripts.set(session.id, t = new Transcript(session.transcript));
          card = buildCard(session, t.update(), config);
        }
        const json = JSON.stringify(card);
        if (json !== sent) { discord.setActivity(card); sent = json; sentAt = now; }
      }
    } catch (e) { log(`tick failed: ${e.stack}`); }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

// ---------- install / uninstall ----------

const isOurs = (h) => typeof h.command === 'string' && h.command.includes('discord-presence') && h.command.includes('presence.mjs');

export function withoutOurHooks(settings) {
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    const kept = !Array.isArray(groups) ? groups : groups
      .map((g) => (Array.isArray(g.hooks) && g.hooks.some(isOurs) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g))
      .filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
    if (!Array.isArray(kept) || kept.length) hooks[event] = kept;
  }
  const { hooks: _, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

function editSettings(change) {
  const file = fs.existsSync(SETTINGS) ? fs.realpathSync(SETTINGS) : SETTINGS;
  let current = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    try { current = JSON.parse(text); } catch { throw new Error(`${file} isn't valid JSON, so I left it alone. Fix it and try again.`); }
    fs.writeFileSync(path.join(HOME, 'settings.backup.json'), text, { mode: 0o600 });
  }
  writeAtomic(file, `${JSON.stringify(change(current), null, 2)}\n`);
}

// Homebrew's real path has the version in it and breaks on upgrade; prefer the stable link on PATH.
function nodePath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, path.basename(process.execPath));
    try { if (fs.realpathSync(candidate) === fs.realpathSync(process.execPath)) return candidate; } catch { /* next */ }
  }
  return process.execPath;
}

function stopDaemon() {
  const pid = daemonPid();
  if (pid) process.kill(pid, 'SIGTERM');
  fs.rmSync(LOCK, { force: true });
}

function install(clientId) {
  clientId ||= loadConfig().clientId;
  if (!/^\d{17,20}$/.test(clientId || '')) throw new Error('Usage: node presence.mjs install <discord-application-id>  (17-20 digits)');
  fs.mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(self) !== path.resolve(SCRIPT)) fs.copyFileSync(self, SCRIPT);
  writeAtomic(CONFIG, `${JSON.stringify({ ...loadConfig(), clientId }, null, 2)}\n`);
  const command = `"${nodePath()}" "${SCRIPT}" hook`;
  editSettings((settings) => {
    const next = withoutOurHooks(settings);
    next.hooks = { ...next.hooks };
    for (const event of EVENTS) {
      next.hooks[event] = [...(next.hooks[event] || []), { hooks: [{ type: 'command', command, timeout: 5 }] }];
    }
    return next;
  });
  stopDaemon(); // the next hook starts the new version
  console.log(`Installed. Start a new Claude Code session with Discord open.\nConfig: ${CONFIG}`);
}

function uninstall() {
  if (fs.existsSync(SETTINGS) && fs.existsSync(HOME)) editSettings(withoutOurHooks);
  stopDaemon();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log('Removed the hooks and the discord-presence folder.');
}

function status() {
  const config = loadConfig();
  const hooks = readJSON(SETTINGS, {}).hooks || {};
  const wired = EVENTS.filter((e) => (hooks[e] || []).some((g) => (g.hooks || []).some(isOurs)));
  const session = pickSession(config);
  console.log(`Application ID  ${config.clientId || 'not set'}`);
  console.log(`Hooks           ${wired.length}/${EVENTS.length} installed`);
  console.log(`Daemon          ${daemonPid() ? `running (pid ${daemonPid()})` : 'not running (starts with the next Claude Code event)'}`);
  console.log(`Discord         ${discordSockets().length ? 'open' : 'not found: open the desktop app'}`);
  if (session) printCard(buildCard(session, new Transcript(session.transcript).update(), config));
  else console.log('Card            nothing to show right now');
  if (fs.existsSync(LOG)) console.log(`\nRecent log:\n${fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-5).join('\n')}`);
}

function printCard(card) {
  const s = Math.max(0, Math.floor((Date.now() - card.timestamps.start) / 1000));
  const clock = `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  console.log(`\n  ${card.name || '(application name)'}\n  ${card.details}\n  ${card.state}\n  ${clock}`);
}

// Shows the card for an existing transcript, without Discord or an install.
function preview(file) {
  if (!file) throw new Error('Usage: node presence.mjs preview <transcript.jsonl> [context-window]');
  const usage = new Transcript(path.resolve(file)).update();
  let first = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try { const e = JSON.parse(line); if (e.cwd && e.timestamp) { first = e; break; } } catch { /* next */ }
  }
  printCard(buildCard({
    dir: first.cwd, startedAt: Date.parse(first.timestamp) || Date.now(),
    contextWindow: Number(process.argv[4]) || 0, activity: 'Running a command',
  }, usage, loadConfig()));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [command, argument] = process.argv.slice(2);
  if (command === 'hook') {
    // Never print or fail here: a broken status card must not get in Claude's way.
    try { hook(); } catch (e) { log(`hook failed: ${e.message}`); }
  } else {
    try {
      const run = { daemon, install: () => install(argument), uninstall, status, preview: () => preview(argument) }[command];
      if (!run) throw new Error('Commands: install <application-id> | uninstall | status | preview <transcript.jsonl>');
      await run();
    } catch (e) { console.error(e.message); process.exitCode = 1; }
  }
}
