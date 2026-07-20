import { LoginForm } from "@/components/LoginForm";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-grape-500 text-2xl">
            ⌘
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Twitch Instance Manager
          </h1>
          <p className="mt-2 text-sm text-ink-300">
            One dashboard for the Twitch accounts you own.
          </p>
        </div>
        <LoginForm nextPath={next ?? "/dashboard"} />
      </div>
    </main>
  );
}
