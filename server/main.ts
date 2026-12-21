import { createFrankensteinServer } from './index';
import { loadWorkBuddyModelIds } from './localWorkBuddy';

const port = Number(process.env.FRANKENSTEIN_PORT || 8787);
const { server, db } = createFrankensteinServer({
    channel: 'hy4-free',
  port,
  workBuddyModelIds: loadWorkBuddyModelIds(),
  serveDist: process.env.NODE_ENV === 'production',
});

server.listen(port, '127.0.0.1', () => {
  console.log(
    `[frankenstein-daemon] listening on http://127.0.0.1:${port} (db: ${db.dbPath})`,
  );
});
