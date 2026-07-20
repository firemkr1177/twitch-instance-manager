import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export const env = {
  supabaseUrl: required("NEXT_PUBLIC_SUPABASE_URL"),
  supabaseServiceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY"),
  twitchClientId: required("TWITCH_CLIENT_ID"),
  twitchClientSecret: required("TWITCH_CLIENT_SECRET"),
  tokenEncryptionKey: required("TOKEN_ENCRYPTION_KEY"),
  relayJwtSecret: required("RELAY_JWT_SECRET"),
  port: Number(process.env.RELAY_PORT ?? 8787),
  allowedOrigins: (process.env.RELAY_ALLOWED_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
};
