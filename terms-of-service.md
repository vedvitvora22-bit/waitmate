# WaitMate — Terms of Service

**Effective date:** Upon production publication  
**Operator:** WaitMate India (restaurant queue and reliability platform)

## 1. Acceptance of terms

By accessing or using WaitMate (the "Service"), you agree to these Terms of Service. If you do not agree, do not use the Service.

## 2. Description of service

WaitMate is a restaurant queue-management and reliability platform. It lets diners join a venue queue, receive a ticket number and estimated wait time, and lets venue owners and a platform founder manage queues, publish announcements, and review venues.

The Service is provided as a demo / operational tool. Wait times are estimates only and are not a guarantee of seating time.

## 3. Customer / diner use

- You may join a queue by providing your name, phone number, party size, and optional preferences.
- You receive a ticket access token once, when the ticket is created. Keep it private. Anyone with the token can act on the ticket (arrive, delay, cancel, rate).
- A share token provides a read-only view (rank, wait, status) to anyone you share it with.
- Tokens expire after 24 hours and are invalidated when a ticket reaches a terminal state.
- One active ticket per device at any one time. Finish or leave your current queue before joining another.

## 4. Venue owner use

- Restaurant owners authenticate with a password (bcrypt-hashed) and receive a server-managed session.
- Owners may manage only their own restaurant's queue. Cross-restaurant access is blocked (403).
- Owner sessions expire (8 hours absolute / 30 minutes idle). Changing your password revokes all sessions.

## 5. Founder / platform use

- Founder functions (restaurant add/edit/delete, global announcements, queue purge, data export) require a founder session.
- Founder credentials are configured via the `FOUNDER_PASSWORD` environment variable and fail closed if unset.

## 6. User conduct

You agree not to:
- use the Service to submit false or misleading reviews or queue data;
- attempt to guess, brute-force, or share access tokens belonging to other customers;
- circumvent authentication, rate limits, or access controls;
- use the Service for any unlawful purpose.

We may suspend or block access for violations.

## 7. Wait times and reliability

Estimated wait times are algorithmic estimates based on current queue length and table availability. A venue may set a manual override wait. The Reliability Score is derived from submitted reviews. All such figures are estimates, not guarantees.

## 8. Disclaimer of warranties

The Service is provided "as is" without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, or non-infringement. We do not guarantee that the Service will be error-free, uninterrupted, secure, or free of delays.

## 9. Limitation of liability

To the fullest extent permitted by law, WaitMate is not liable for indirect, incidental, consequential, or punitive damages arising out of or in connection with the Service, including reliance on wait-time estimates or queue status.

## 10. Data and privacy

Your use of the Service is also governed by our Privacy Policy. Personal data (name, phone, etc.) is collected and used as described there.

## 11. Termination

We may suspend or terminate access to the Service at any time, with or without notice. Venue data may be removed via founder purge endpoints.

## 12. Changes to these terms

We may revise these terms. Continued use after changes constitutes acceptance.

## 13. Governing law

These terms are governed by the laws of India (Maharashtra), without regard to conflict-of-law principles.

## 14. Contact

Questions: terms@waitmate.example (placeholder — configure before publication).
