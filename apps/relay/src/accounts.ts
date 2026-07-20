import { createClient } from "@supabase/supabase-js";
import { env } from "./env.js";
import { decrypt, encrypt } from "./crypto.js";
import { TwitchError, refreshUserToken } from "./twitch.js";
import type { AccountRow, PublicAccount } from "./types.js";

export const db = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const TOKEN_COLUMNS =
  "id, profile_id, twitch_user_id, login, display_name, avatar_url, slot, " +
  "access_token_enc, refresh_token_enc, scopes, expires_at, status";

export function toPublic(row: AccountRow): PublicAccount {
  return {
    id: row.id,
    twitchUserId: row.twitch_user_id,
    login: row.login,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    slot: row.slot,
    status: row.status,
  };
}

export async function loadAccounts(profileId: string): Promise<AccountRow[]> {
  const { data, error } = await db
    .from("twitch_accounts")
    .select(TOKEN_COLUMNS)
    .eq("profile_id", profileId)
    .order("slot", { ascending: true });

  if (error) throw new Error(`Failed to load accounts: ${error.message}`);
  // The client is untyped (no generated Database types), so PostgREST widens
  // the row shape here. The select list above is the contract.
  return (data ?? []) as unknown as AccountRow[];
}

async function markNeedsReauth(accountId: string): Promise<void> {
  await db
    .from("twitch_accounts")
    .update({ status: "needs_reauth" })
    .eq("id", accountId);
}

/** One refresh in flight per account, so N concurrent sends can't race. */
const refreshLocks = new Map<string, Promise<string>>();

export class ReauthRequiredError extends Error {
  constructor(readonly accountId: string, readonly login: string) {
    super(`Account ${login} needs to be reconnected`);
    this.name = "ReauthRequiredError";
  }
}

/**
 * Returns a valid access token for the account, refreshing and persisting a
 * new one when the stored token is within 60s of expiry. Mutates `row` so the
 * caller's cached copy stays current.
 */
export async function getValidAccessToken(row: AccountRow): Promise<string> {
  if (row.status === "needs_reauth") {
    throw new ReauthRequiredError(row.id, row.login);
  }

  const expiresAt = new Date(row.expires_at).getTime();
  if (expiresAt > Date.now() + 60_000) {
    return decrypt(row.access_token_enc);
  }

  const existing = refreshLocks.get(row.id);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const refreshed = await refreshUserToken(decrypt(row.refresh_token_enc));

      const accessEnc = encrypt(refreshed.accessToken);
      const refreshEnc = encrypt(refreshed.refreshToken);

      const { error } = await db
        .from("twitch_accounts")
        .update({
          access_token_enc: accessEnc,
          refresh_token_enc: refreshEnc,
          expires_at: refreshed.expiresAt.toISOString(),
          scopes: refreshed.scopes,
          status: "ok",
        })
        .eq("id", row.id);
      if (error) throw new Error(`Failed to persist refreshed token: ${error.message}`);

      row.access_token_enc = accessEnc;
      row.refresh_token_enc = refreshEnc;
      row.expires_at = refreshed.expiresAt.toISOString();
      row.scopes = refreshed.scopes;
      row.status = "ok";

      return refreshed.accessToken;
    } catch (cause) {
      // 400/401 from the refresh endpoint means the grant is gone for good —
      // the user revoked it or changed their password. Flag it and stop
      // retrying; anything else (network, 5xx) stays transient.
      if (cause instanceof TwitchError && cause.status >= 400 && cause.status < 500) {
        row.status = "needs_reauth";
        await markNeedsReauth(row.id);
        throw new ReauthRequiredError(row.id, row.login);
      }
      throw cause;
    } finally {
      refreshLocks.delete(row.id);
    }
  })();

  refreshLocks.set(row.id, pending);
  return pending;
}
