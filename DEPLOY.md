# Vercel + Supabase Deploy Guide (Fixed)

මේ project එක Vercel එකේ deploy කරන්න සහ Supabase tables හරි හැටි හදන්න මේ steps follow කරන්න.

## 🔴 ප්‍රධාන ගැටලුව (කුමක්ද fix කළේ)

පැරණි SQL files order එක වැරදි වුණා:
- `supabase/migrations/006` සහ `007` ට `users` / `user_exchange_keys` tables ඕනේ
- ඒ tables හදන්නේ `sql/multi_user_schema.sql` එකෙන්
- ඒ නිසා numbered migrations කලින් run කළොත් error එනවා

**Fix:** `sql/00_FULL_SETUP.sql` එකක් හදලා තියෙනවා — **එක file එකක්** paste කරලා run කරන්න. Order එක හරි, idempotent (නැවත run කරන්න පුළුවන්).

---

## Step 1 — Supabase project

1. https://supabase.com → New project
2. Project Settings → API:
   - `Project URL` → `SUPABASE_URL`
   - `service_role` key (secret) → `SUPABASE_SERVICE_ROLE_KEY`
3. SQL Editor වෙත යන්න
4. `sql/00_FULL_SETUP.sql` මුළු file එක copy-paste කරලා **Run**
5. Success එනවා නම් හරි. Error ආවොත් message එක copy කරලා බලන්න (බොහෝ විට already exists — ignore කරන්න පුළුවන්)

---

## Step 2 — Secrets generate කරන්න

```bash
# JWT_SECRET
openssl rand -base64 48

# ENCRYPTION_KEY (32 bytes hex)
openssl rand -hex 32

# CRON_SECRET
openssl rand -hex 16
```

---

## Step 3 — Vercel deploy

1. GitHub එකට push කරන්න (හෝ Vercel CLI)
2. Vercel → New Project → import
3. Environment Variables (Production + Preview):

| Name | Value |
|------|--------|
| `SUPABASE_URL` | https://xxxx.supabase.co |
| `SUPABASE_SERVICE_ROLE_KEY` | eyJ... (service_role) |
| `JWT_SECRET` | (generated) |
| `ENCRYPTION_KEY` | (generated hex) |
| `CRON_SECRET` | (generated) |
| `TRIAL_DAYS` | 7 (optional) |

4. Deploy

**Important:** Production එකේ in-memory DB use වෙන්නේ නැහැ. `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` නැත්නම් app crash වෙනවා (ඒක හරි behaviour).

---

## Step 4 — First admin

1. App open කරලා signup කරන්න
2. Supabase SQL Editor:

```sql
UPDATE users SET role = 'admin' WHERE email = 'your@email.com';
```

3. Logout → login again → `/admin` යන්න පුළුවන්

---

## Step 5 — Cron jobs

Vercel Cron හෝ cron-job.org:

| Job | URL | Interval |
|-----|-----|----------|
| Lifecycle | `https://YOUR_DOMAIN/api/cron/scan?secret=CRON_SECRET` | every 1 min |
| Full scan | `https://YOUR_DOMAIN/api/cron/full-scan?secret=CRON_SECRET` | every 5 min |

Header: `Authorization: Bearer CRON_SECRET` දාන්න පුළුවන් (query secret වෙනුවට).

---

## SQL files භාවිතය (summary)

| File | When |
|------|------|
| **`sql/00_FULL_SETUP.sql`** | **Fresh project — මේක පමණක් run කරන්න** |
| Individual files in `sql/` + `supabase/migrations/` | Already partial schema තියෙනවා නම් incremental |

නව project එකකට individual files order එකෙන් run කරන්න **එපා**. `00_FULL_SETUP.sql` use කරන්න.

---

## Common errors

| Error | Fix |
|-------|-----|
| `relation "users" does not exist` | `00_FULL_SETUP.sql` full run කරන්න (order fix) |
| `DB_NOT_CONFIGURED` on Vercel | Env vars set කරලා Redeploy |
| Unique violation on scan_runs | Normal — lock busy; ignore |
| RLS policy already exists | Safe — script handles with DO blocks |

---

## Local test

```bash
npm install
# .env.local with same vars
npm run dev
```


---

## Register → "permission denied for table users"

Supabase table grants / RLS issue. Fix:

1. SQL Editor එකේ **`sql/01_FIX_PERMISSIONS.sql`** full file paste → Run
2. Vercel env check කරන්න:
   - `SUPABASE_SERVICE_ROLE_KEY` = **service_role** key (anon key නෙවෙයි)
   - Project Settings → API → `service_role` `secret`
3. Vercel Redeploy
4. Register නැවත try කරන්න

Service role key use කරනවා නම් RLS bypass වෙනවා. Anon key දැම්මොත් permission denied එනවා.
