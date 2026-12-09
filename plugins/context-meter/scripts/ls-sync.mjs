import { LS_CACHE_PATH, fetchConversationsFromLS, writeJsonAtomic } from './paths.mjs';

async function main() {
  const fresh = await fetchConversationsFromLS(6000);
  if (fresh) {
    await writeJsonAtomic(LS_CACHE_PATH, fresh);
  }
}

main().catch(() => process.exit(0));
