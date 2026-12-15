import { NextResponse, after } from 'next/server';
import { assertHarmonicCron } from '../../../../lib/harmonicSaved/cronAuth.js';
import { loadState, runScan } from '../../../../lib/breaker530/scan.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * cron-job.org every 7 minutes:  GET /api/cron/breaker530?secret=CRON_SECRET
 * Only scans while the button on the Scanner tab is ON. Replies immediately (cron-job.org times out at 30s);
 * the scan finishes in the background.
 */
async function handle(request) {
  const auth = await assertHarmonicCron(request);
  if (auth?.error) return auth.error;
  const st = await loadState();
  if (!st.enabled) return NextResponse.json({ ok: true, skipped: 'scanner is OFF' });
  after(async () => { try { await runScan('cron'); } catch (e) { console.error('[cron/breaker530]', e); } });
  return NextResponse.json({ ok: true, started: true, at: new Date().toISOString() });
}
export const GET = handle;
export const POST = handle;
