-- Two-factor is optional for collaborators, external partners included (docs/multi-user.md §1.4). The hub used to set
-- totp_required on every external user: one who never set two-factor up is no longer asked for it. Whoever has it set up
-- keeps it, and a colleague the admin switched it on for keeps the requirement.
UPDATE admin_users SET totp_required=0 WHERE external=1 AND totp_secret IS NULL;
