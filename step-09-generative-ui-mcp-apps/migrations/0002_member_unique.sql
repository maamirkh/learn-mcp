-- One membership per person per company, so the per-request role lookup
-- (src/auth/context.ts) can never find two rows with different roles.
create unique index "member_organizationId_userId_uidx" on "member" ("organizationId", "userId");
