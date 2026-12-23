import { config } from 'dotenv';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';

config({ path: '.env.local' });
config();

/** Applies 0087_email_suppressions_reshape.sql idempotently (reshapes a pre-existing email_suppressions table to the 0086 shape). Safe to replay on every deploy. */
async function main() {
  const { db, client } = await import('../src/db/index');
  const path = join(process.cwd(), 'drizzle', '0087_email_suppressions_reshape.sql');
  const raw = readFileSync(path, 'utf8');
  const statements = raw
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .filter(
      (s) =>
        !s.startsWith('--') || s.split('\n').some((l) => !l.startsWith('--')),
    );
  console.log(`applying ${statements.length} statements...`);
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i]!;
    try {
      await db.execute(sql.raw(stmt));
      console.log(`  [${i + 1}/${statements.length}] ok`);
    } catch (err) {
      const cause = (err as { cause?: { message?: string } })?.cause;
      const msg = `${err instanceof Error ? err.message : String(err)} ${cause?.message ?? ''}`;
      if (msg.includes('already exists') || msg.includes('duplicate')) {
        console.log(`  [${i + 1}/${statements.length}] already exists, skipping`);
      } else {
        console.error(`  [${i + 1}/${statements.length}] FAILED: ${msg}`);
        throw err;
      }
    }
  }
  await db.execute(sql`
    INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
    SELECT 'manual-0087-email-suppressions-reshape', 1796200000000
    WHERE NOT EXISTS (
      SELECT 1 FROM drizzle.__drizzle_migrations
      WHERE hash = 'manual-0087-email-suppressions-reshape'
    )
  `);
  console.log('done.');
  await client.end({ timeout: 5 });
}
main().catch((err) => {
  console.error('apply fatal:', err);
  process.exit(1);
});
