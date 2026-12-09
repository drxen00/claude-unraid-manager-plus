// unraid-watch: checks the server every few minutes without AI, asks Claude
// (read-only) to explain new problems and to write a morning report, and
// sends both to the owner's Discord DM, with buttons for the few fixes it is
// allowed to make. The owner can also set rules in plain words ("don't tell
// me about X until Y", "let me know when Z"): Claude turns them into a rule,
// the watcher validates and checks it (rules.mjs). Started by the
// container's entrypoint as root, so Claude's user cannot read its Discord
// token or its state; Claude itself runs as that user.
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ActionBook, CATALOG, describeOffer, validateSuggestions } from './actions.mjs';
import { askClaude, chatPrompt, fixPrompt, incidentPrompt, morningPrompt } from './claude.mjs';
import { collect, parseDockerPs } from './checks.mjs';
import { loginExpiry, loginFindings } from './login.mjs';
import { loadConfig } from './config.mjs';
import { approvalRow, startDiscord } from './discord.mjs';
import { APPROVAL_MS, FixBroker, HOST_FIX_FILES, HOST_FIX_LATEST, serveFixSocket } from './fix.mjs';
import { diff, emptyState, failureFindings, openIncidents } from './incidents.mjs';
import {
  addAlert, addMute, addNote, describeCondition, describeRule, emptyPrefs, listRules, matches,
  mutedBy, normalizePrefs, parseMuteArgs, partition, removeRules, restoreRules, step, validIds,
} from './rules.mjs';
import { asClaude, claudeDockerEnv, run } from './run.mjs';
import { pinStateDir } from './statedir.mjs';
import { msUntil } from './schedule.mjs';
import { AlertFeed, LinkCodes, createPanelApi } from './panel.mjs';
import { SysSampler } from './sysinfo.mjs';
import { serveAdminSocket, startWraith } from './wraith.mjs';
import { HostTerminal } from './terminal.mjs';
import { ClaudeChats } from './claudechat.mjs';
import { ownedFs } from './ownedfs.mjs';
import { UptimeMonitor } from './uptime.mjs';
import { investigatePrompt } from './claude.mjs';
import { spawn } from 'node:child_process';

const HELP = [
  'Talk to me normally, e.g. "why is plex slow?", "don\'t tell me about disk space until a disk hits 99%", "let me know when the parity check finishes", "snooze that till Friday". Rules apply right away and come with an Undo button.',
  '',
  '**Commands:**',
  '• `report`: the full server report now',
  '• `status`: problems I currently know about',
  '• `check`: run the checks now',
  '• `rules`: your mutes, alerts and notes, with their ids',
  '• `remove <id>` (e.g. `remove m1`) or `remove all`',
  '• `mute <word> [7d|12h|forever]`, `snooze <word> [days]`, `note <text>`: quick versions without Claude',
  '• `help`: this list',
  'To fix something, tap 🛠️ Fix it on an alert or just ask ("sonarr says permission denied, fix it"). Claude asks you with Allow / Deny before every single change.',
].join('\n');

const ICON = { critical: '🔴', warning: '⚠️' };
const HISTORY = 12;
// Words that mean "the thing we just talked about": Claude resolves those.
const VAGUE = new Set(['', 'that', 'this', 'it', 'these', 'those', 'them', 'all', 'everything']);

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}

async function writeJson(path, value) {
  await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error(`unraid-watch: not started: ${err.message}`);
    process.exit(2);
  }

  // Every path below goes through the checked, open directory (statedir.mjs).
  const stateDir = await pinStateDir(cfg.stateDir, { uid: process.getuid?.() ?? 0 });
  // Marks this appdata folder as the tool's own data: host-fix never changes
  // anything below a folder that has it.
  await writeFile(join(stateDir, '.claude-unraid-watch'), 'claude-unraid-manager watcher state\n', { mode: 0o600 });
  // The key for host fixes (update, chown); host-fix-setup prints the steps
  // to allow it on the Unraid host. Only root (this process) can read it.
  const hostFixKey = join(stateDir, 'host-fix-key');
  if (!(await exists(hostFixKey))) {
    const k = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'claude-unraid-manager-host-fix', '-f', hostFixKey]);
    if (k.code !== 0) console.error(`unraid-watch: could not create the host-fix key: ${(k.stderr || k.stdout).trim().slice(0, 200)}`);
  }
  const statePath = join(stateDir, 'state.json');
  const prefsPath = join(stateDir, 'prefs.json');
  // First start or unreadable: start clean (open problems are re-reported).
  let state = await readJson(statePath, emptyState());
  if (!state || typeof state.open !== 'object') state = emptyState();
  let prefs = normalizePrefs(await readJson(prefsPath, emptyPrefs()));
  const saveState = () => writeJson(statePath, state);
  const savePrefs = () => writeJson(prefsPath, prefs);

  // The latest raw facts from the checks, for new alerts' starting point.
  let facts = null;
  let containers = [];

  // Apply one validated rule change. Returns { message, created, removed }.
  async function applyRule(s) {
    let message;
    let created = [];
    let removed = [];
    if (s.action === 'watch.mute') {
      const r = addMute(prefs, s.spec);
      prefs = r.prefs;
      created = [r.rule.id];
      const n = openIncidents(state).filter((i) => matches(r.rule, i)).length;
      message = `${describeRule(r.rule)}.${n ? ` That covers ${n} open problem${n === 1 ? '' : 's'}.` : ''}`;
    } else if (s.action === 'watch.alert') {
      const r = addAlert(prefs, s.spec, facts && { ...facts, open: openIncidents(state) });
      prefs = r.prefs;
      created = [r.rule.id];
      const already = r.rule.last === true && r.rule.when.type !== 'notification';
      message = `${describeRule(r.rule)}.${already ? ' That is already the case right now, so I will tell you the next time it happens.' : ''}`;
    } else if (s.action === 'watch.note') {
      const r = addNote(prefs, s.spec.text);
      prefs = r.prefs;
      created = [r.rule.id];
      message = `${describeRule(r.rule)}.`;
    } else if (s.action === 'watch.remove') {
      const r = removeRules(prefs, s.spec.ids);
      prefs = r.prefs;
      removed = r.removed;
      message = `🗑️ Removed: ${r.removed.map((x) => `\`${x.id}\``).join(', ')}.`;
    } else if (s.action === 'watch.undo') {
      if (s.spec.remove.length) {
        try {
          prefs = removeRules(prefs, s.spec.remove).prefs;
        } catch {
          // Already removed by hand: fine.
        }
      }
      prefs = restoreRules(prefs, s.spec.add);
      message = '↩️ Undone.';
    } else {
      throw new Error('unknown rule action');
    }
    await savePrefs();
    return { message, created, removed };
  }

  const book = new ActionBook({
    run,
    auditPath: join(stateDir, 'audit.jsonl'),
    local: {
      ...Object.fromEntries(
        ['watch.mute', 'watch.alert', 'watch.note', 'watch.remove', 'watch.undo'].map((a) => [a, async (o) => (await applyRule(o)).message]),
      ),
      'watch.fix': async (o) => {
        const busy = activeMode !== null;
        startFix(o.spec.problems);
        return busy
          ? '🛠️ Queued: Claude starts on it as soon as the current task is done, and asks you before every change.'
          : '🛠️ On it. Claude looks into it now and asks you before every change.';
      },
    },
  });

  // One Claude run at a time; later requests wait their turn.
  let queue = Promise.resolve();
  function withClaude(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  // The last few messages, so "snooze that" in a fresh Claude run knows what
  // "that" is.
  const history = [];
  function remember(who, text) {
    history.push({ who, text: String(text).replace(/\s+/g, ' ').slice(0, 600) });
    while (history.length > HISTORY) history.shift();
  }

  // Without Discord (Wraith only) there is nobody to DM: messages are dropped.
  let bot = { send: async () => null, typing() {} };
  let discordUp = false;
  async function say(text, offers = []) {
    remember('bot', text);
    await bot.send(text, offers);
  }

  // ── Wraith server panel (wraith.mjs, panel.mjs) ──
  const wraithPath = join(stateDir, 'wraith.json');
  const wraithState = (await readJson(wraithPath, {})) ?? {};
  let wraithLink = wraithState?.link && typeof wraithState.link.user === 'string' ? wraithState.link : null;
  const saveWraith = (alertState) => writeJson(wraithPath, {
    link: wraithLink, alerts: alertState ?? alertFeed.state, chatNames: wraithState.chatNames ?? {}, uptime: wraithState.uptime ?? [],
  });
  const alertFeed = new AlertFeed(wraithState?.alerts, { save: (s) => saveWraith(s) });
  const linkCodes = new LinkCodes();
  let wraith = null;
  let wraithName = 'Unraid';
  let chats = null;
  let uptime = null;

  const ctx = () => ({ prefs, history: [...history] });

  // Send Claude's reply. apply: rule changes were asked for in the owner's
  // own chat message, so they take effect now, with an Undo button; in
  // reports and alerts they are only offered as buttons.
  async function respond(text, suggestions, { apply = false, fixFor = [] } = {}) {
    const valid = validateSuggestions(suggestions, containers);
    const done = [];
    const offers = [];
    const undo = { add: [], remove: [] };
    for (const s of valid) {
      if (apply && CATALOG[s.action].local) {
        try {
          const r = await applyRule(s);
          done.push(`✅ ${r.message}`);
          undo.remove.push(...r.created);
          undo.add.push(...r.removed);
          await book.audit({ who: 'owner (chat)', action: s.action, target: s.target, spec: s.spec, result: 'ok' });
        } catch (err) {
          done.push(`⚠️ ${err.message}`);
        }
      } else {
        offers.push({ ...s, id: book.offer(s) });
      }
    }
    if (undo.add.length || undo.remove.length) {
      const u = { action: 'watch.undo', target: 'undo', spec: undo };
      offers.push({ ...u, id: book.offer(u) });
    }
    if (fixFor.length) {
      const f = { action: 'watch.fix', target: 'fix', spec: { problems: fixFor.map((i) => ({ id: i.key, problem: i.title, detail: i.detail })) } };
      offers.push({ ...f, id: book.offer(f) });
    }
    const exact = offers.map(describeOffer).filter(Boolean).map((d) => `Tap to: ${d}`);
    const tail = [...done, ...exact];
    await say(tail.length ? `${text}\n\n${tail.join('\n')}` : text, offers);
  }

  // Which kind of Claude run is going on: fix requests during a report or an
  // alert are refused, and the owner sees where a request comes from.
  let activeMode = null;
  async function ask(prompt, mode = 'report') {
    const stop = setInterval(() => bot.typing(), 8000);
    bot.typing();
    activeMode = mode;
    try {
      return await askClaude(cfg, prompt, { asClaude, mode });
    } finally {
      activeMode = null;
      clearInterval(stop);
    }
  }

  function startFix(problems) {
    withClaude(async () => {
      const r = await ask(fixPrompt(problems, ctx()), 'fix');
      await say(r.ok ? `🛠️ **Fix report**\n${r.text}` : `🛠️ Claude could not finish: ${r.error}`);
    }).catch((err) => console.error(`unraid-watch: fix run failed: ${err.stack ?? err}`));
  }

  const shownIncidents = () => partition(prefs, openIncidents(state)).shown;

  function plainList(incidents) {
    if (!incidents.length) return '✅ No open problems.';
    return incidents.map((i) => `${ICON[i.severity] ?? '•'} **${i.title}**${i.detail ? `\n   ${i.detail}` : ''}`).join('\n');
  }

  function statusText() {
    const { shown, muted } = partition(prefs, openIncidents(state));
    const tail = muted.length ? `\n_${muted.length} muted problem${muted.length === 1 ? '' : 's'} not shown: type \`rules\`._` : '';
    return plainList(shown) + tail;
  }

  let checking = false;
  // A check asked for while one runs (a site went down) runs right after it.
  let checkAgain = false;
  async function check({ quiet = false } = {}) {
    if (checking) {
      checkAgain = true;
      return { raised: [], resolved: [] };
    }
    checking = true;
    try {
      const res = await collect(cfg, { run, asClaude });
      containers = res.containers.length ? res.containers : containers;
      const findings = [...res.findings, ...failureFindings(res.failed), ...(uptime ? uptime.findings() : []), ...(await loginCheck())];
      const d = diff(state, findings, res.failed);
      state = d.state;
      await saveState();

      facts = res.facts;
      const st = step(prefs, { ...facts, open: openIncidents(state) });
      prefs = st.prefs;
      if (st.lifted.length || st.fired.length || st.expired.length) await savePrefs();

      const raised = d.raised.filter((i) => !mutedBy(prefs, i));
      // A mute that ended: its problems, if still there, come back once.
      for (const i of openIncidents(state)) {
        if (raised.some((r) => r.key === i.key) || mutedBy(prefs, i)) continue;
        if (st.lifted.some((l) => matches(l.rule, i))) raised.push(i);
      }
      const resolved = d.resolved.filter((i) => !mutedBy(prefs, i));

      // Wraith's #alerts: every new and cleared problem the owner's rules
      // let through, also during a report.
      if (wraith) {
        for (const [list, kind] of [[raised, 'raised'], [resolved, 'resolved']]) {
          for (const i of list) {
            const event = await alertFeed.record(i, kind);
            wraith.emitEvent(wraithLink?.user, { type: 'alert.new', event });
            if (alertFeed.notifies(event)) {
              wraith.attention({ id: event.id, severity: event.severity, cat: event.cat, category: event.category, title: event.title, detail: event.detail, at: event.ts });
            }
          }
        }
      }

      // The owner's own alerts always go out, also during a report.
      for (const { rule, detail } of st.fired) {
        const more = rule.repeat ? ` I'll keep telling you; \`remove ${rule.id}\` to stop.` : '';
        await say(`🔔 **${rule.say}**${detail ? `\n${detail}` : ''}\n_You asked me to tell you when ${describeCondition(rule.when)}.${more}_`);
      }
      for (const { rule, detail } of st.lifted) {
        await say(`🔔 Back to telling you about \`${rule.match}\`: ${detail}.`);
      }
      for (const rule of st.expired) {
        await say(`⌛ Stopped watching for: "${rule.say}" (the time you set ran out).`);
      }

      if (!quiet) {
        if (resolved.length) {
          await say(`✅ **Cleared:**\n${resolved.map((i) => `• ${i.title}`).join('\n')}`);
        }
        // Claude's own login running out is not for Claude to look into (it
        // needs the owner's browser; once expired, Claude cannot run at all).
        for (const i of raised.filter((x) => x.source === 'login')) await say(`🔑 **${i.title}**\n${i.detail}`);
        const forClaude = raised.filter((x) => x.source !== 'login');
        if (forClaude.length && (await investigate(forClaude))) {
          await say(`${plainList(forClaude)}\n\n_Claude is looking into this in your Wraith Claude channel._`);
        } else if (forClaude.length) {
          withClaude(async () => {
            const r = await ask(incidentPrompt(forClaude, shownIncidents(), ctx()));
            if (r.ok) {
              const head = forClaude.some((i) => i.severity === 'critical') ? '🔴 **New problem**' : '⚠️ **New problem**';
              await respond(`${head}\n${r.text}`, r.actions, { fixFor: forClaude });
            } else {
              await say(`${plainList(forClaude)}\n\n_(Claude could not look into this: ${r.error})_`);
            }
          }).catch((err) => console.error(`unraid-watch: incident report failed: ${err.stack ?? err}`));
        }
      }
      return { raised, resolved };
    } finally {
      checking = false;
      if (checkAgain) {
        checkAgain = false;
        setTimeout(() => check().catch((err) => console.error(`unraid-watch: check failed: ${err.stack ?? err}`)), 1000);
      }
    }
  }

  // Claude's login expiry (login.mjs): looked up at most once an hour.
  let login = { at: 0, findings: [] };
  async function loginCheck() {
    if (Date.now() - login.at > 3_600_000) {
      const exp = await loginExpiry(cfg, asClaude).catch(() => null);
      login = { at: Date.now(), findings: loginFindings(exp) };
    }
    return login.findings;
  }

  /** A report-style entry in Wraith's #alerts, with a push. */
  async function postReport(title, text) {
    if (!wraith) return;
    const event = await alertFeed.record({ source: 'report', severity: 'info', title, detail: text.replace(/\*\*/g, '') }, 'report');
    wraith.emitEvent(wraithLink?.user, { type: 'alert.new', event });
    if (alertFeed.notifies(event)) wraith.attention({ id: event.id, severity: event.severity, cat: event.cat, category: event.category, title: event.title, detail: (event.detail ?? '').slice(0, 300), at: event.ts });
  }

  // New problems: one Claude chat in Wraith per batch, to find the cause and
  // say what to do. It changes nothing without the owner's Allow in that
  // chat. At most a few an hour, so a flapping server cannot run up a bill.
  const investigations = [];
  async function investigate(problems) {
    if (!chats || !wraithLink) return false;
    const hourAgo = Date.now() - 3_600_000;
    while (investigations.length && investigations[0] < hourAgo) investigations.shift();
    if (investigations.length >= 6) return false;
    const title = `${problems[0].title}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`.slice(0, 70);
    try {
      const st = await chats.open({ permissionMode: 'default' });
      investigations.push(Date.now());
      await chats.rename(st.sessionId, `Looking into: ${title}`);
      chats.whenDone(st.sessionId, async ({ ok, text }) => {
        await postReport(`Claude looked into: ${title}`, ok && text ? text : 'Claude could not finish looking into it. Open the Claude channel to see how far it got.');
        chats.end(st.sessionId, 'finished');
      });
      chats.message(st.sessionId, investigatePrompt(problems, prefs));
      return true;
    } catch (err) {
      console.error(`unraid-watch: could not start a Wraith investigation: ${err.message}`);
      return false;
    }
  }

  async function report() {
    await check({ quiet: true });
    await withClaude(async () => {
      const r = await ask(morningPrompt(shownIncidents(), ctx()));
      if (r.ok) await respond(`☀️ **Server report**\n${r.text}`, r.actions);
      else await say(`☀️ **Server report** (without Claude: ${r.error})\n${statusText()}`);
      await postReport('Morning report', r.ok ? r.text : `Claude could not write it (${r.error}). Open problems:\n${statusText()}`);
    });
  }

  // Typed commands; returns the reply, '' when already answered, or null
  // when the text is for Claude.
  async function command(text) {
    const [first, ...restWords] = text.split(/\s+/);
    const word = first.toLowerCase();
    const rest = restWords.join(' ').trim();
    if (!rest) {
      if (word === 'help' || word === '?') return HELP;
      if (word === 'status') return statusText();
      if (['rules', 'mutes', 'muted', 'notes', 'alerts'].includes(word)) return listRules(prefs);
      if (word === 'report') {
        await report();
        return '';
      }
      if (word === 'check') {
        const d = await check();
        return d.raised.length || d.resolved.length ? '' : `Checked. Nothing new.\n${statusText()}`;
      }
    }
    if (['remove', 'unmute', 'forget', 'cancel', 'delete'].includes(word) && rest) {
      const ids = validIds(rest);
      if (!ids) return null; // "forget about plex": let Claude work out which rule
      const r = await applyRule({ action: 'watch.remove', spec: { ids } });
      return r.message;
    }
    if (word === 'mute' || word === 'snooze') {
      const spec = parseMuteArgs(rest, word === 'snooze' ? 7 : null);
      if (VAGUE.has(spec.match.replace(/\*/g, '').toLowerCase())) return null;
      return `✅ ${(await applyRule({ action: 'watch.mute', spec })).message}`;
    }
    if (word === 'note' && rest) return `✅ ${(await applyRule({ action: 'watch.note', spec: { text: rest } })).message}`;
    if (word === 'wraith' && rest.toLowerCase() === 'link') {
      if (!wraith) return 'Wraith is not set up: put a Wraith connection code in the template first.';
      const { code } = linkCodes.issue();
      return `🔗 Wraith link code: **${code}**\nOpen #system or #alerts in your Wraith space and type it into "Link your panel account". It works once, for 10 minutes.${wraithLink ? '\n_A Wraith account is linked already; linking again replaces it._' : ''}`;
    }
    return null;
  }

  async function onText(raw) {
    const text = raw.trim();
    if (!text) return;
    remember('owner', text);
    let reply;
    try {
      reply = await command(text);
    } catch (err) {
      reply = `⚠️ ${err.message}`;
    }
    if (reply === '') return;
    if (reply !== null) return say(reply);
    return withClaude(async () => {
      const r = await ask(chatPrompt(text, shownIncidents(), ctx()), 'chat');
      if (r.ok) await respond(r.text, r.actions, { apply: true });
      else await say(`Claude could not answer: ${r.error}`);
    });
  }

  // One Allow/Deny question per change Claude asks for (fix.mjs).
  const approvals = new Map();
  async function askOwner({ what, detail, reason, source, origin }) {
    // Wraith first: the chat this came from, else the Approvals list in the
    // Claude channel (claudechat.mjs); Discord only without Wraith.
    const inChat = Boolean(chats?.chatFor(origin));
    if (chats && (inChat || wraithLink)) {
      // From a Wraith chat, the policy's label ("from your Claude app
      // session") would be wrong: say where it really comes from.
      const from = inChat ? 'asked in this chat' : source;
      const summary = `${what.replace(/\*\*/g, '')}${from ? ` (${from})` : ''}${detail ? `\n${detail.replace(/\*\*/g, '')}` : ''}${reason ? `\nWhy: ${reason}` : ''}`;
      const asked = chats.ask(origin, { tool: 'Claude wants to change something', summary, inbox: Boolean(wraithLink) });
      const d = asked && (await asked);
      if (d) return d;
    }
    // Otherwise Discord; without it nobody can say yes.
    if (!discordUp) return 'deny';
    const id = randomBytes(9).toString('base64url');
    const from = source ? ` (${source})` : '';
    // detail: the exact command or the diff, and any warning, under the headline.
    const text = `🛠️ **Claude wants to ${what}**${from}${detail ? `\n${detail}` : ''}${reason ? `\nWhy: ${reason}` : ''}\n_Nothing happens unless you tap Allow (within 15 minutes)._`;
    remember('bot', text);
    const msg = await bot.send(text, [], { rows: [approvalRow(id)] });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        approvals.delete(id);
        msg?.edit({ components: [] }).catch(() => {});
        say('⌛ No answer in 15 minutes, so that change was not made.').catch(() => {});
        resolve('timeout');
      }, APPROVAL_MS);
      approvals.set(id, { resolve, timer });
    });
  }
  function onApproval(id, allow) {
    const a = approvals.get(id);
    if (!a) return 'That request is no longer waiting. Nothing was changed.';
    approvals.delete(id);
    clearTimeout(a.timer);
    a.resolve(allow ? 'allow' : 'deny');
    remember('owner', allow ? '(tapped Allow)' : '(tapped Deny)');
    return allow ? '👍 Allowed. Working on it…' : '👎 Denied. Nothing was changed.';
  }

  // host-fix on the Unraid host, with the watcher's own key (made above).
  const hostFixReady = Boolean(cfg.sshHost) && (await exists(hostFixKey));
  const hostFix = hostFixReady
    // input: the command for exec, or a file's new content for write (stdin).
    ? (args, timeoutMs, input) => run('ssh', [
      '-T', '-i', hostFixKey, '-p', String(cfg.sshPort),
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=5', '-o', 'LogLevel=ERROR',
      '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(stateDir, 'known_hosts')}`,
      `root@${cfg.sshHost}`, '--', args.join(' '),
    ], { timeoutMs, input })
    : null;
  if (hostFix) {
    const v = await hostFix(['version'], 15_000);
    const ver = Number(v.stdout.trim());
    if (v.code === 0 && ver < HOST_FIX_FILES) {
      console.log(`unraid-watch: host fixes over SSH to ${cfg.sshHost} (host-fix ${ver}); commands in containers and config edits need the newer host-fix: docker exec -it claude-unraid-manager host-fix-setup, step 1`);
    } else if (v.code === 0 && ver < HOST_FIX_LATEST) {
      console.log(`unraid-watch: host fixes over SSH to ${cfg.sshHost} (host-fix ${ver}); a safer host-fix is available, please copy it: docker exec -it claude-unraid-manager host-fix-setup, step 1`);
    } else if (v.code === 0) console.log(`unraid-watch: host fixes over SSH to ${cfg.sshHost} (host-fix ${v.stdout.trim()})`);
    else console.log(`unraid-watch: host fixes not working yet (${(v.stderr || v.stdout).trim().slice(0, 200) || `exit ${v.code}`}); updates and permission fixes need host-fix-setup`);
  }

  const broker = new FixBroker({
    askOwner,
    run,
    hostFix,
    audit: (e) => book.audit(e),
    containers: () => containers,
    notify: (text) => say(text),
    permission: (origin, args) => (chats ? chats.permission(origin, args) : { behavior: 'deny', message: 'Wraith is not set up.' }),
    rules: {
      status: () => {
        const { shown, muted } = partition(prefs, openIncidents(state));
        const problems = shown.length ? shown.map((i) => `- [${i.severity}] ${i.title} (id ${i.key})${i.detail ? `: ${i.detail}` : ''}`).join('\n') : 'No open problems.';
        return `Open problems:\n${problems}${muted.length ? `\n(${muted.length} more muted)` : ''}\n\nRules:\n${listRules(prefs)}`;
      },
      apply: async (item) => (await applyRule(item)).message,
    },
    policy: () => {
      if (activeMode === 'report') return { refuse: 'Fix tools are not used during reports and alerts. Say what you would change; the owner can tap Fix it.' };
      return { source: activeMode === 'chat' ? 'you asked in this chat' : activeMode === 'fix' ? 'Fix it' : 'from your Claude app session' };
    },
  });

  if (cfg.discord) {
    const connectDiscord = () => startDiscord(cfg, {
      onText,
      onApproval,
      onFix: async (id, who) => {
        const r = await book.approve(id, who);
        remember('bot', r.message);
        return r;
      },
      onSkip: (ids) => book.withdraw(ids),
    });
    try {
      bot = await connectDiscord();
      discordUp = true;
    } catch (err) {
      // Discord alone: fail, and the entrypoint restarts us. With Wraith
      // too, Wraith keeps working and Discord is tried again now and then.
      if (!cfg.wraith) throw err;
      console.error(`unraid-watch: Discord did not connect (${err.message}); Wraith keeps working, trying Discord again every 5 minutes`);
      const retry = setInterval(async () => {
        try {
          bot = await connectDiscord();
          discordUp = true;
          clearInterval(retry);
          console.log('unraid-watch: Discord connected');
        } catch {
          // Still not: next time.
        }
      }, 5 * 60_000);
      retry.unref?.();
    }
  }

  if (cfg.wraith) {
    const sys = new SysSampler();
    sys.start();
    // The panel polls every few seconds: one docker ps serves them all.
    let psCache = { at: 0, rows: [] };
    const freshContainers = async () => {
      if (Date.now() - psCache.at < 3000) return psCache.rows;
      const ps = await run('docker', ['ps', '-a', '--format', '{{json .}}'], { timeoutMs: 20_000 });
      psCache = { at: Date.now(), rows: ps.code === 0 ? parseDockerPs(ps.stdout) : containers };
      return psCache.rows;
    };

    // #terminal: a root shell on the host, only when the owner turned it on
    // (template) and allowed its key on the host (wraith-terminal-setup).
    let terminal = null;
    let terminalHint = 'The terminal is off. To turn it on: set "Wraith terminal" to host in the Unraid template, then run docker exec -it claude-unraid-manager wraith-terminal-setup.';
    if (cfg.wraithTerminal) {
      const termKey = join(stateDir, 'wraith-terminal-key');
      if (!(await exists(termKey))) {
        const k = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'claude-unraid-manager-wraith-terminal', '-f', termKey]);
        if (k.code !== 0) console.error(`unraid-watch: could not create the terminal key: ${(k.stderr || k.stdout).trim().slice(0, 200)}`);
      }
      const sshArgs = (tty) => [
        tty ? '-tt' : '-T', '-i', termKey, '-p', String(cfg.sshPort),
        '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=5', '-o', 'LogLevel=ERROR',
        '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(stateDir, 'known_hosts')}`,
        `root@${cfg.sshHost}`, '--',
      ];
      if (!cfg.sshHost) {
        terminalHint = 'The terminal needs "Unraid SSH host" in the template (the server\'s LAN IP).';
      } else {
        const probe = await run('ssh', [...sshArgs(false), 'echo wraith-terminal-ok'], { timeoutMs: 15_000 });
        if (probe.code === 0 && probe.stdout.includes('wraith-terminal-ok')) {
          terminal = new HostTerminal({
            spawnShell: (script) => spawn('ssh', [...sshArgs(true), script], { stdio: ['pipe', 'pipe', 'pipe'] }),
            emit: (e) => wraith?.emitEvent(wraithLink?.user, e),
            audit: (e) => book.audit(e),
          });
          console.log(`unraid-watch: Wraith terminal: root shell on ${cfg.sshHost} works`);
        } else {
          terminalHint = 'The terminal is turned on in the template, but the host does not accept its key yet: run docker exec -it claude-unraid-manager wraith-terminal-setup and follow the steps, then restart the container.';
          console.log(`unraid-watch: Wraith terminal not working yet (${(probe.stderr || probe.stdout).trim().slice(0, 200) || `exit ${probe.code}`}); run wraith-terminal-setup`);
        }
      }
    }

    // The Claude channel: Claude Code as Claude's user, asking in Wraith.
    let claudeVersion;
    const claudeUid = Number((await run('id', ['-u', cfg.claudeUser])).stdout.trim()) || 99;
    chats = new ClaudeChats({
      home: cfg.claudeHome,
      workspace: '/workspace',
      // The watcher's own Claude runs (reports, alerts, Discord replies) are
      // not chats: not listed, opened or started in.
      hidden: [cfg.claudeCwd],
      // Claude's user owns the transcripts' folders: only its own regular
      // files are read or deleted there (ownedfs.mjs).
      fs: ownedFs(claudeUid),
      // Written by Claude's user, so a link in its folders gains nothing.
      saveUpload: async (dir, path, raw) => {
        const r = await asClaude(cfg, ['sh', '-c', 'umask 022 && mkdir -p -- "$1" && cat > "$2"', 'sh', dir, path], { input: raw, timeoutMs: 30_000 });
        if (r.code !== 0) throw Object.assign(new Error(`Could not save the file: ${(r.stderr || `exit ${r.code}`).trim().slice(0, 200)}`), { status: 500, code: 'upload_failed' });
      },
      uid: claudeUid,
      gid: cfg.claudeGid,
      spawnClaude: (args, { cwd, chatId }) => spawn('runuser', [
        '-u', cfg.claudeUser, '--',
        'env', '-u', 'UNRAID_API_KEY', '-u', 'DISCORD_BOT_TOKEN', '-u', 'WRAITH_PANEL_CODE',
        `HOME=${cfg.claudeHome}`, `USER=${cfg.claudeUser}`, `LOGNAME=${cfg.claudeUser}`, `WRAITH_CHAT_ID=${chatId}`, ...claudeDockerEnv(cfg),
        'claude', ...args,
      ], { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }),
      // The whole process group: runuser and the claude under it.
      signal: (child, sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } },
      emit: (e) => wraith?.emitEvent(wraithLink?.user, e),
      notify: (e) => wraith?.notice(e),
      names: () => wraithState.chatNames ?? {},
      saveNames: async (n) => { wraithState.chatNames = n; await saveWraith(); },
    });

    uptime = new UptimeMonitor({
      saved: wraithState.uptime ?? [],
      save: async (list) => { wraithState.uptime = list; await saveWraith(); },
      onChange: () => { check().catch((err) => console.error(`unraid-watch: check failed: ${err.stack ?? err}`)); },
    });
    uptime.start();

    const api = createPanelApi({
      terminal,
      terminalHint,
      uptime,
      claude: chats,
      claudeVersion: async () => {
        if (claudeVersion === undefined) {
          const v = await asClaude(cfg, ['claude', '--version'], { timeoutMs: 20_000 });
          claudeVersion = v.code === 0 ? v.stdout.trim().split(/\s+/)[0] || null : null;
        }
        return claudeVersion;
      },
      link: () => wraithLink,
      setLink: async (l) => {
        // The old account's open views lock at once (sent while it is still
        // the linked one: events only ever go to the linked account).
        const was = wraithLink?.user;
        if (was && was !== l?.user) wraith?.emitEvent(was, { type: 'locked' });
        wraithLink = l;
        await saveWraith();
      },
      codes: linkCodes,
      linkHint: `On the Unraid server, open the terminal and run: docker exec -it claude-unraid-manager wraith-link${cfg.discord ? ' (or DM the watcher bot "wraith link")' : ''}. Then type the code it shows here.`,
      hostname: () => wraithName,
      sys,
      disks: () => facts?.disks ?? null,
      incidents: shownIncidents,
      containers: freshContainers,
      run,
      act: async (action, name) => {
        const id = book.offer({ action, target: name, reason: 'tapped in Wraith' });
        const r = await book.approve(id, 'owner (Wraith)');
        psCache.at = 0;
        return r;
      },
      alerts: alertFeed,
      test: async (event) => {
        wraith?.emitEvent(wraithLink?.user, { type: 'alert.new', event });
        wraith?.attention({ id: event.id, severity: event.severity, cat: event.cat, category: event.category, title: event.title, detail: event.detail, at: event.ts });
      },
      audit: (e) => book.audit(e),
    });
    wraith = startWraith({
      url: cfg.wraith.url,
      token: cfg.wraith.token,
      api,
      linkedUser: () => wraithLink?.user ?? null,
      onName: (n) => { wraithName = n; },
    });
    try {
      await mkdir(dirname(cfg.adminSocket), { recursive: true, mode: 0o700 });
      await serveAdminSocket(cfg.adminSocket, { issueCode: () => linkCodes.issue(), linked: () => Boolean(wraithLink) });
    } catch (err) {
      console.error(`unraid-watch: cannot listen on ${cfg.adminSocket}: ${err.message}; wraith-link will not work (Discord "wraith link" still does)`);
    }
    console.log(`unraid-watch: Wraith server panel on (${cfg.wraith.url})${wraithLink ? '' : '; not linked yet: docker exec -it claude-unraid-manager wraith-link'}`);
  }

  try {
    await mkdir(dirname(cfg.fixSocket), { recursive: true, mode: 0o750 });
    await serveFixSocket(cfg.fixSocket, broker, { gid: cfg.claudeGid });
    console.log(`unraid-watch: fix requests on ${cfg.fixSocket}`);
  } catch (err) {
    console.error(`unraid-watch: cannot listen for fix requests on ${cfg.fixSocket}: ${err.message}; Claude cannot change anything`);
  }

  const when = cfg.reportTime === 'off' ? 'no morning report' : `the morning report at ${cfg.reportTime}`;
  await say(`👋 Unraid watcher started. I check the server every ${cfg.intervalMinutes} minutes and send ${when}. Type \`help\` for commands.`);

  await check().catch((err) => console.error(`unraid-watch: check failed: ${err.stack ?? err}`));
  setInterval(() => {
    check().catch((err) => console.error(`unraid-watch: check failed: ${err.stack ?? err}`));
  }, cfg.intervalMinutes * 60_000);

  if (cfg.reportTime !== 'off') {
    const schedule = () => {
      setTimeout(async () => {
        try {
          await report();
        } catch (err) {
          console.error(`unraid-watch: morning report failed: ${err.stack ?? err}`);
        }
        schedule();
      }, msUntil(cfg.reportTime));
    };
    schedule();
  }
}

main().catch((err) => {
  console.error(`unraid-watch: fatal: ${err.stack ?? err}`);
  process.exit(1);
});
