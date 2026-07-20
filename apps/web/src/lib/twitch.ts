/**
 * Scopes, in the order Twitch wants them:
 *  - user:read:chat   read chat via EventSub
 *  - user:write:chat  send chat via Helix POST /chat/messages
 *  - user:bot         lets this account be addressed as a chat participant
 */
export const TWITCH_SCOPES = ["user:read:chat", "user:write:chat", "user:bot"] as const;

export function buildAuthorizeUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: process.env.TWITCH_CLIENT_ID!,
    redirect_uri: process.env.TWITCH_REDIRECT_URI!,
    response_type: "code",
    scope: TWITCH_SCOPES.join(" "),
    state,
    // Without this Twitch silently reuses the browser's current session and
    // you would connect the same account 12 times.
    force_verify: "true",
  });
  return `https://id.twitch.tv/oauth2/authorize?${params}`;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string[];
}

export async function exchangeCode(code: string): Promise<TokenResponse> {
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.TWITCH_CLIENT_ID!,
      client_secret: process.env.TWITCH_CLIENT_SECRET!,
      code,
      grant_type: "authorization_code",
      redirect_uri: process.env.TWITCH_REDIRECT_URI!,
    }),
  });
  if (!response.ok) {
    throw new Error(`Twitch token exchange failed: ${await response.text()}`);
  }
  return (await response.json()) as TokenResponse;
}

export interface TwitchUser {
  id: string;
  login: string;
  display_name: string;
  profile_image_url: string;
}

export async function fetchSelf(accessToken: string): Promise<TwitchUser> {
  const response = await fetch("https://api.twitch.tv/helix/users", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Client-Id": process.env.TWITCH_CLIENT_ID!,
    },
  });
  if (!response.ok) {
    throw new Error(`Twitch /users failed: ${await response.text()}`);
  }
  const body = (await response.json()) as { data: TwitchUser[] };
  const user = body.data[0];
  if (!user) throw new Error("Twitch returned no user for this token");
  return user;
}
