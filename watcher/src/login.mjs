// Claude's claude.ai login runs out 29 days after the owner signed in, and
// renewing the access token does not push that date back. When it has, the
// watcher's Claude, the Wraith Claude channel and Remote Control all stop. So
// the watcher warns a week ahead, like any other problem (Wraith #alerts,
// Discord).
//
// The date comes from `claude-login --expiry`, run as Claude's user: the
// watcher (root) never reads Claude's credentials file itself.

export const LOGIN_WARN_DAYS = 7;
const DAY = 86_400_000;
const HOW = 'Renew it: Unraid Docker tab → claude-unraid-manager → Console, press Ctrl-b then d, and run claude-login.';

/** Problems for a login expiring at `expiryMs` (null: unknown, or not a claude.ai login). */
export function loginFindings(expiryMs, now = Date.now()) {
  if (!Number.isFinite(expiryMs) || expiryMs <= 0) return [];
  const left = expiryMs - now;
  const date = new Date(expiryMs).toISOString().slice(0, 10);
  if (left <= 0) {
    return [{
      source: 'login', key: 'login:claude:expired', severity: 'critical',
      title: "Claude's login has expired",
      detail: `It ran out on ${date}. Claude, the Claude channel and Remote Control are down until you log in again. ${HOW}`,
    }];
  }
  if (left >= LOGIN_WARN_DAYS * DAY) return [];
  const days = Math.floor(left / DAY);
  const inWords = days === 0 ? 'less than a day' : days === 1 ? '1 day' : `${days} days`;
  return [{
    // The title keeps the date (not the days left), so it stays one problem.
    source: 'login', key: 'login:claude:soon', severity: 'warning',
    title: `Claude's login expires on ${date}`,
    detail: `${inWords} left. After that Claude, the Claude channel and Remote Control stop. ${HOW}`,
  }];
}

/** The login's expiry in ms, or null (an API key or token, not logged in, not recorded). */
export async function loginExpiry(cfg, asClaude, env = process.env) {
  if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) return null;
  const r = await asClaude(cfg, ['claude-login', '--expiry'], { timeoutMs: 15_000 });
  const ms = r.code === 0 ? Number(r.stdout.trim()) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}
