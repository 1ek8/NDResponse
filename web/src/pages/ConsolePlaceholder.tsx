export function ConsolePlaceholder() {
  return (
    <main className="min-h-screen bg-neutral-50 text-neutral-950">
      <div className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-12">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">NDResponse</h1>
        <p className="mt-3 max-w-xl text-base leading-7 text-neutral-600">
          Ops console placeholder. Conversation monitoring, human takeover, and recovery metrics
          will appear here once the agent is connected.
        </p>
        <dl className="mt-8 grid gap-4 border-t border-neutral-200 pt-6 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium text-neutral-900">Console route</dt>
            <dd className="mt-1 font-mono text-neutral-600">/</dd>
          </div>
          <div>
            <dt className="font-medium text-neutral-900">Customer chat route</dt>
            <dd className="mt-1 font-mono text-neutral-600">/c/:token</dd>
          </div>
        </dl>
      </div>
    </main>
  );
}
