-- Load-test data for one team: 5,000 open deals, 15,000 contacts, 300,000 emails and 5,000 briefs.
-- psql "$DATABASE_URL" -v key_id=<api_keys.id> -f apps/api/load/seed.sql
WITH c AS (
  INSERT INTO connections (api_key_id, kind, account, secret, status) VALUES (:key_id, 'hubspot', 'load', 'x', 'reconnect') RETURNING id
)
INSERT INTO deals (api_key_id, connection_id, crm_id, name, amount, currency, stage, stage_since, rep, close_date, crm_created_at, last_in_at, last_out_at, buyers)
SELECT :key_id, c.id, 'load' || g, 'Load deal ' || g, 1000 + g * 37 % 90000, 'USD', 'Proposal sent', now() - interval '12 days', 'Rep ' || g % 40,
       current_date + g % 60, now() - interval '60 days', now() - interval '3 days', now() - interval '5 days', 2
FROM c, generate_series(1, 5000) g;
INSERT INTO deal_contacts (deal_id, email, name)
SELECT d.id, 'c' || n || '@' || d.crm_id || '.example', 'Contact ' || n FROM deals d, generate_series(1, 3) n WHERE d.api_key_id = :key_id;
INSERT INTO messages (api_key_id, connection_id, message_key, from_email, from_name, from_us, subject, body, sent_at)
SELECT :key_id, d.connection_id, d.crm_id || '/' || n, 'c' || 1 + n % 3 || '@' || d.crm_id || '.example', 'Contact ' || 1 + n % 3, n % 2 = 0,
       'Proposal', repeat('We would like to go live before March if the price works. ', 12), now() - n * interval '14 hours'
FROM deals d, generate_series(1, 60) n WHERE d.api_key_id = :key_id;
INSERT INTO message_people (message_id, email) SELECT id, from_email FROM messages WHERE api_key_id = :key_id;
INSERT INTO briefs (deal_id, body, made_by)
SELECT d.id, jsonb_build_object('read', 60, 'total', 60, 'risks', '[]'::jsonb,
  'summary', jsonb_build_array(jsonb_build_object('text', 'They want to go live before March.', 'source', 'm1', 'quote', 'go live before March')),
  'steps', jsonb_build_array(jsonb_build_object('text', 'Send the price', 'source', 'm1', 'quote', 'if the price works', 'owner', 'us', 'due', NULL))), 'rules'
FROM deals d WHERE d.api_key_id = :key_id;
ANALYZE;
