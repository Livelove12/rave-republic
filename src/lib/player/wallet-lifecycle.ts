/** Existing account ownership is never derived from provider emails/usernames. */
export function gameWalletDatabaseHooks(provision: (playerId: string) => Promise<void>) {
  const safeProvision = async (playerId: string) => {
    try { await provision(playerId); } catch { /* Provider outages must not break auth or log raw errors. */ }
  };
  return {
    user: {
      create: { after: async (user: { id: string; emailVerified: boolean }) => {
        // Do not allocate provider resources for unverified email signups.
        if (user.emailVerified) await safeProvision(user.id);
      } },
      update: { after: async (user: { id: string; emailVerified: boolean }) => {
        if (user.emailVerified) await safeProvision(user.id);
      } },
    },
    session: { create: { after: async (session: { userId: string }) => safeProvision(session.userId) } },
  };
}
