// Runs Claude's Docker filter (dockerfilter.mjs), as root, from the entrypoint:
//   node docker-filter.mjs <proxy socket> <filter socket> <gid>
// The filter socket is made 0660 for root and the group (Claude's, 100), in a
// directory only root and that group can enter.
import { chmodSync, chownSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { createDockerFilter } from './dockerfilter.mjs';

const [upstream, socket, gidArg] = process.argv.slice(2);
const gid = Number(gidArg);
if (!upstream || !socket || !Number.isInteger(gid)) {
  console.error('usage: docker-filter.mjs <proxy socket> <filter socket> <gid>');
  process.exit(64);
}

const dir = dirname(socket);
mkdirSync(dir, { recursive: true, mode: 0o750 });
chownSync(dir, 0, gid);
chmodSync(dir, 0o750);
rmSync(socket, { force: true });

const server = createDockerFilter({ upstream });
// The socket is created with the process umask; tighten it before chmod so
// there is no moment it is open to everyone.
process.umask(0o117);
server.listen(socket, () => {
  chownSync(socket, 0, gid);
  chmodSync(socket, 0o660);
  console.log(`claude-docker-filter: Claude's Docker access on ${socket} (secrets hidden)`);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
