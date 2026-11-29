# VOTEXA — Online College & Campus Voting System

Professional Node.js/Express + MySQL application using the VOTEXA brand, the approved Royal Blue/Purple/Navy/White visual system, responsive layouts, connected election/voting workflows, and animated UI states.

## Run
1. Install MySQL Server 8.0 and ensure the MySQL80 service is running.
2. Copy `.env.example` to `.env`.
3. Set DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME and SESSION_SECRET.
4. Run `npm install`.
5. Run `npm start`.
6. Open http://localhost:3000 (do not use Live Server for the application).

The server bootstraps the `voting1` database/tables without dropping existing tables and preserves the duplicate-vote unique key `(election_id, voter_id, position_id)`.

## Important URLs
- Landing: http://localhost:3000
- Voter Login: http://localhost:3000/voter/login.html
- Admin Login: http://localhost:3000/admin/login.html
- First-time Admin Setup: http://localhost:3000/admin/setup.html

## Design system
Royal Blue #2563EB · Vivid Purple #7C3AED · Dark Navy #0B1736 · Soft White #F8FAFC · Green #16A34A · Orange #F59E0B · Red #DC2626 · Gold #D4A72C.

## Security
Passwords are hashed with bcryptjs. Authentication and authorization are enforced server-side. Vote submissions are transaction-protected and the existing `uq_vote_once_per_position` constraint must not be removed.

## Notifications
In-app notifications are built in. Email, push and SMS are optional integrations controlled by environment configuration; do not put provider secrets in frontend files.

## File uploads
Profile images are validated and stored under `uploads/profiles`. Voter/candidate import files are processed server-side.
