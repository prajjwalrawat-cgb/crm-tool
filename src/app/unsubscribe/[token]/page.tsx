import type { Metadata } from 'next';
import { headers } from 'next/headers';

import { unsubscribePreview } from '@/lib/ai-teammates/diyaa/unsubscribe';
import { clientIpBucket, rateLimitHit } from '@/lib/lead-capture/rate-limit';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Unsubscribe',
  robots: { index: false, follow: false },
  // The token is in this page's URL: never send it on as a Referer.
  referrer: 'no-referrer',
};

type Props = { params: Promise<{ token: string }> };

/**
 * Public confirm page (/unsubscribe/:token). It only reads: link scanners follow links, so the
 * address is listed by the form's POST, never by this GET. A refused token or an over-limit
 * client sees the same generic copy, with no other data.
 */
export default async function UnsubscribePage({ params }: Props) {
  const { token } = await params;
  const allowed = await rateLimitHit(`unsub:${clientIpBucket(await headers())}`, 30, 60);
  const preview = allowed ? await unsubscribePreview(token) : null;

  return (
    <main className="flex min-h-screen items-start justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-[480px] rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        {preview ? (
          <>
            <h1 className="text-lg font-semibold text-slate-900">
              Unsubscribe {preview.maskedEmail} from emails from {preview.workspaceName}?
            </h1>
            <form method="post" action={`/api/public/unsubscribe/${encodeURIComponent(token)}`} className="mt-6">
              <input type="hidden" name="confirm" value="1" />
              <button
                type="submit"
                className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-400"
              >
                Unsubscribe
              </button>
            </form>
          </>
        ) : (
          <p className="text-sm text-slate-700">This link is invalid or has expired.</p>
        )}
      </div>
    </main>
  );
}
