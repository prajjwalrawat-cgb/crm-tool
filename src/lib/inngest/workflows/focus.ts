import { cron } from 'inngest';

import { dueTenants, runFocusDaily, sendFocusEmails } from '@/lib/focus/daily';

import { inngest } from '../client';
import { eachTenant } from './each-tenant';

/**
 * Today's Focus morning job, every 30 minutes. A tenant is due once its local
 * time passes digest_time (catching up later the same local day). One step
 * generates for every due tenant (Inngest bills per step); emails get a step per
 * tenant that generated this run, so a slow SMTP call has its own retry.
 */
export const focusDaily = inngest.createFunction(
  {
    id: 'focus-daily',
    name: 'Focus: morning reminders and emails',
    retries: 1,
    concurrency: { limit: 1 },
    triggers: [cron('*/30 * * * *')],
  },
  async ({ step }) => {
    const gen = await step.run('generate', async () => {
      const tenantIds = await dueTenants(new Date());
      return eachTenant(tenantIds, 'focus-daily', (tenantId) => runFocusDaily(tenantId));
    });
    const emailed: Record<string, unknown> = {};
    for (const [tenantId, r] of Object.entries(gen.ok)) {
      if (!r.ran) continue;
      emailed[tenantId] = await step.run('email-' + tenantId, () => sendFocusEmails(tenantId));
    }
    return { failed: gen.failed, emailed };
  },
);
