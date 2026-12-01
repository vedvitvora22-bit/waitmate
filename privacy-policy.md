# WaitMate — Privacy Policy

**Effective date:** Upon production publication  
**Operator:** WaitMate India (restaurant queue and reliability platform)  
**Contact:** privacy@waitmate.example (placeholder — configure before publication)

## 1. Introduction

WaitMate ("we", "us", "our") operates a restaurant queue-management platform that lets diners join a venue queue, receive a ticket number and estimated wait, and lets venue owners and a platform founder manage queues. This Privacy Policy describes what information we collect, how we use it, and how it is protected.

This policy reflects the implemented behaviour of the WaitMate production service. It should be reviewed by legal counsel before publication.

## 2. Information we collect

### Customer / diner information
When a diner joins a queue (remotely or at the venue) we collect:
- name (guest name)
- phone number (Indian mobile, +91 format)
- party size
- seating preference
- special requests
- device identifier (device_id), if provided
- ticket access token and share token (cryptographically random 256-bit values)

Raw access/share tokens are returned to the customer exactly once (when the ticket is created) and are never stored in raw form. Only SHA-256 hashes of the tokens and their expiry timestamps are stored.

### Restaurant / owner information
- restaurant name, category, address, city, price range, description, image URL
- table capacity and dining pace (base prep time)
- owner-set WhatsApp alert phone number (optional)
- restaurant owner password hash (bcrypt; never stored in plaintext and never returned in API responses)

### Founder / platform information
- founder password hash (bcrypt; fail-closed when not configured)
- platform-wide queue and analytics data

### Automatically collected
- IP address (used for rate limiting and abuse protection; not stored with ticket data beyond the rate-limit window)
- timestamps (join, arrive, notify, seat, rate, expiry) in UTC and Asia/Kolkata (IST)

## 3. How we use information

- To create and manage queue tickets and estimate wait times.
- To display queue position and status to the ticket holder (via access token) and to a limited public share view (via share token).
- To enable venue owners to manage their queue (notify, seat, remove, toggle queue state).
- To compute and display a Reliability Score based on submitted reviews.
- To authenticate founders and restaurant owners and enforce role-based access.
- For rate limiting and abuse protection (per-IP, per-endpoint request limits).
- For operational communications (WhatsApp alerts, when an owner configures a WhatsApp number).

## 4. Ticket access and sharing

- Ticket data is accessible only with a valid, ticket-specific access token (held by the ticket holder).
- A separate, read-only share token exposes only rank, wait time, and status — no customer name, phone, or tokens, and no ability to cancel, delay, or modify the ticket.
- Access tokens expire after 24 hours and are invalidated when a ticket reaches a terminal state (cancelled, seated, no_show, expired, completed).
- Token hashes (not raw tokens) are stored. Token comparison is constant-time.

## 5. Cookies and sessions

- Founder and owner authentication use server-managed sessions stored in Firestore.
- Session cookies (`__wm_founder_session`, `__wm_owner_session`) are HttpOnly, SameSite=Strict, and Secure over HTTPS.
- Sessions have an 8-hour absolute lifetime and a 30-minute idle timeout.
- Session identifiers are 256-bit random values stored as SHA-256 hashes; plaintext session IDs are never stored.
- Logging out revokes the server-side session. Changing a password revokes all sessions for that principal.

## 6. Information we do NOT collect or store

- No payment or financial information.
- No government ID or biometric data.
- No precise GPS location (location is implicit in the selected venue only).
- No third-party analytics or tracking scripts.
- No founder or owner passwords in browser storage or in plaintext anywhere.

## 7. Third parties

The WaitMate web shell loads public, versioned resources from content delivery networks:
- Tailwind CSS (cdn.tailwindcss.com)
- Lucide icons (unpkg.com)
- QR code library (cdnjs.cloudflare.com)
- Google Fonts (fonts.googleapis.com / gstatic.com)

These CDNs may receive standard request metadata (IP, referer, browser) per their own policies. WaitMate does not send customer data to these CDNs. The service worker caches static shell assets locally and never caches API responses.

## 8. Data retention

- Active queue tickets are retained while the ticket is active (waiting / notified / delayed).
- Expired, cancelled, or no-show tickets are retained as historical records unless removed via the founder purge endpoints.
- Reviews and Reliability Score history are retained unless removed by the founder.
- Session records are removed on logout or expiry.
- There is no automated deletion schedule; restaurant owners and the founder can purge queue entries via protected endpoints (`/api/founder/queue/clear-venue`, `/api/founder/queue/purge`, `/api/founder/queue/purge-ghosts`).

Retention periods should be finalised and disclosed before production publication.

## 9. Your rights

You may request:
- access to personal data associated with your ticket or reviews,
- correction of inaccurate data,
- deletion of your ticket data or reviews (contact the venue or the platform founder).

Exercise rights by contacting the venue owner or using the founder/purge endpoints via the platform founder.

## 10. Security

- All secret credentials (Firebase service account, founder password) are server-side only and never embedded in frontend code.
- API responses use `Cache-Control: no-store` so live queue data is never cached by browsers or proxies.
- API errors return generic messages; no stack traces or credential material is returned to clients.
- Rate limiting protects public endpoints from abuse.
- Cross-origin requests are subject to a CORS allowlist (configurable via `CORS_ALLOWED_ORIGINS`).

No internet service can guarantee absolute security. We implement reasonable technical and organisational measures.

## 11. Changes to this policy

We may update this policy. Continued use of the service after changes constitutes acceptance. Material changes will be notified via the global announcement banner in the app.

## 12. Contact

Questions about this policy: privacy@waitmate.example (placeholder — configure before publication).
