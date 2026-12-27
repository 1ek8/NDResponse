interface ChatPlaceholderProps {
  token: string;
}

export function ChatPlaceholder({ token }: ChatPlaceholderProps) {
  return (
    <main className="min-h-screen bg-neutral-100 text-neutral-950">
      <div className="mx-auto flex min-h-screen max-w-xl flex-col bg-white shadow-sm">
        <header className="border-b border-neutral-200 px-5 py-4">
          <p className="text-base font-semibold">Dellivery delivery support</p>
          <p className="mt-0.5 text-sm text-neutral-500">Chat placeholder</p>
        </header>
        <section className="flex flex-1 flex-col justify-center gap-3 px-5 py-10">
          <div className="max-w-sm rounded-2xl rounded-bl-md bg-neutral-100 px-4 py-3 text-sm leading-6 text-neutral-700">
            Customer chat will appear here. The message thread and reply box are added in Phase 6.
          </div>
          <p className="text-xs text-neutral-500">
            Conversation token: <span className="font-mono">{token}</span>
          </p>
        </section>
      </div>
    </main>
  );
}
