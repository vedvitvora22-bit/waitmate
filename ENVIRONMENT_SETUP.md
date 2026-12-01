# WaitMate — Environment Setup & Secret Management

This document describes how to configure WaitMate's environment variables
securely for local development and Vercel deployment. It contains no
credentials, private keys, tokens, or passwords.

## 1. Local development configuration

1. Copy `.env.example` to `.env`:
   ```
   cp .env.example .env
   ```
2. Edit `.env` and replace every placeholder with your own values.
   Do not copy values from any other environment file.
3. Restrictive file permissions (recommended on macOS/Linux):
   ```
   chmod 600 .env
   ```
   This makes the file readable/writable only by your user account.
4. `.env` is ignored by Git and must never be committed.

Required local variables (see `.env.example` for descriptions):
- `FIREBASE_SERVICE_ACCOUNT` — Firebase service-account JSON for Firestore access
- `PROJECT_ID` — Firebase/GCP project ID
- `FOUNDER_PASSWORD` — Founder bootstrap credential (REQUIRED; founder auth fails closed when unset)
- `UNIVERSAL_HOST_PASSWORD` — Universal host password (optional; falls back to hardcoded default)
- `DEMO_MODE` — Demo mode flag (`true`/`false`)

`api/_firestore.js` reads Firebase credentials from environment variables
at runtime. It never writes secrets to disk and never sends them to the
frontend.

## 2. Vercel environment configuration

Vercel project settings are managed in the Vercel dashboard under
Project Settings → Environment Variables, or via the Vercel CLI.

Add each variable from `.env.example` to the appropriate Vercel
environment (Production, Preview, Development) with your own values.

Do NOT commit `.env`, `.env.local`, or `.vercel/.env.development.local`
to Git. These files are ignored.

The `.vercel/` directory contains Vercel CLI state. Do not delete the
entire `.vercel` directory. The file `.vercel/.env.development.local` is
a local Vercel development environment file and is ignored by Git.

Note: This document does not claim that any Vercel dashboard variables
have been configured. Verify in the Vercel dashboard or CLI before
deploying.

## 3. Server-side-only secret handling

All secrets (`FIREBASE_SERVICE_ACCOUNT`, `FOUNDER_PASSWORD`,
`UNIVERSAL_HOST_PASSWORD`) are consumed exclusively by server-side code
in `api/`. They are never placed in frontend JavaScript, HTML, or CSS,
and nothing in `public/` references them.

`api/_firestore.js` uses service-account credentials only to obtain an
OAuth2 access token from Google and then calls Firestore REST endpoints.
The raw private key never leaves the server.

## 4. Environment differences

| Variable | Local (`.env`) | Vercel Development | Vercel Preview | Vercel Production |
|----------|----------------|--------------------|----------------|-------------------|
| FIREBASE_SERVICE_ACCOUNT | Your local dev service account | Your dev service account | Your preview service account | Your production service account |
| PROJECT_ID | your dev project id | your dev project id | your preview project id | your production project id |
| FOUNDER_PASSWORD | your local value | your dev value | your preview value | your production value |
| UNIVERSAL_HOST_PASSWORD | your local value | your dev value | your preview value | your production value |
| DEMO_MODE | `false` (recommended) | per environment | per environment | per environment |

Use distinct Firebase service accounts and distinct passwords per
environment where possible. Do not reuse the production service account
for local development.

## 5. Verifying configuration without printing values

To confirm a variable is present without exposing its value:

### Shell (bash/zsh)
```
# Returns 0 if set, 1 if unset/empty (value is not printed)
[ -n "${FIREBASE_SERVICE_ACCOUNT:-}" ] && echo "FIREBASE_SERVICE_ACCOUNT is set" || echo "FIREBASE_SERVICE_ACCOUNT is MISSING"
[ -n "${PROJECT_ID:-}" ] && echo "PROJECT_ID is set" || echo "PROJECT_ID is MISSING"
[ -n "${FOUNDER_PASSWORD:-}" ] && echo "FOUNDER_PASSWORD is set" || echo "FOUNDER_PASSWORD is MISSING"
[ -n "${UNIVERSAL_HOST_PASSWORD:-}" ] && echo "UNIVERSAL_HOST_PASSWORD is set" || echo "UNIVERSAL_HOST_PASSWORD is MISSING"
```

### Node.js (server-side only)
```
node -e "
const vars = ['FIREBASE_SERVICE_ACCOUNT','PROJECT_ID','FOUNDER_PASSWORD','UNIVERSAL_HOST_PASSWORD'];
vars.forEach(v => console.log(v + ': ' + (process.env[v] ? 'SET' : 'MISSING')));
"
```

Never run `echo $FIREBASE_SERVICE_ACCOUNT`, `cat .env`, or any command
that prints secret values to the terminal.

## 6. File permissions summary

| File | Recommended permissions | Git status |
|------|------------------------|------------|
| `.env` | `600` (owner only) | Ignored |
| `.env.example` | `644` (commit-able sanitized template) | Trackable |
| `.env.local` | `600` | Ignored |
| `.vercel/.env.development.local` | `600` | Ignored |
| `public/` | — | No secrets permitted |
