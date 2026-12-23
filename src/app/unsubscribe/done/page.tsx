import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Unsubscribe',
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<{ [key: string]: string | string[] | undefined }> };

/**
 * Where the confirm form lands (303 from the unsubscribe endpoint). Shows no data. `?error=1` means
 * the link was good but saving failed, so the person is asked to try again rather than told it worked.
 */
export default async function UnsubscribeDonePage({ searchParams }: Props) {
  const failed = (await searchParams).error === '1';
  return (
    <main className="flex min-h-screen items-start justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-[480px] rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        {failed ? (
          <>
            <h1 className="text-lg font-semibold text-slate-900">Something went wrong.</h1>
            <p className="mt-2 text-sm text-slate-700">Please try again from the link in the email.</p>
          </>
        ) : (
          <>
            <h1 className="text-lg font-semibold text-slate-900">You&apos;re unsubscribed.</h1>
            <p className="mt-2 text-sm text-slate-700">You won&apos;t get these emails again.</p>
          </>
        )}
      </div>
    </main>
  );
}
