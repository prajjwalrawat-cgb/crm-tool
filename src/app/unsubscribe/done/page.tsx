import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Unsubscribed',
  robots: { index: false, follow: false },
};

/** Where the confirm form lands (303 from the unsubscribe endpoint). Static: it shows no data. */
export default function UnsubscribeDonePage() {
  return (
    <main className="flex min-h-screen items-start justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-[480px] rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-slate-900">You&apos;re unsubscribed.</h1>
        <p className="mt-2 text-sm text-slate-700">You won&apos;t get these emails again.</p>
      </div>
    </main>
  );
}
