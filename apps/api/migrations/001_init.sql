CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- One API key is one sales team. A connection is one mailbox or one HubSpot account, with its credential encrypted.
-- cursor: Gmail's historyId, or the last HubSpot modification time read.
CREATE TABLE connections (
  id              bigserial PRIMARY KEY,
  api_key_id      bigint NOT NULL REFERENCES api_keys(id),
  kind            text NOT NULL CHECK (kind IN ('gmail', 'hubspot')),
  account         text NOT NULL,
  secret          text NOT NULL,
  -- reconnect: the credential was refused, so syncing has stopped until a new one is saved.
  status          text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'retrying', 'reconnect')),
  error           text,
  attempts        int NOT NULL DEFAULT 0,
  cursor          text,
  sync_after      timestamptz NOT NULL DEFAULT now(),
  last_synced_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, kind, account)
);
CREATE INDEX connections_due_idx ON connections (sync_after) WHERE status <> 'reconnect';

CREATE TABLE deals (
  id              bigserial PRIMARY KEY,
  api_key_id      bigint NOT NULL REFERENCES api_keys(id),
  connection_id   bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  crm_id          text NOT NULL,
  name            text NOT NULL,
  amount          numeric(16, 2),
  currency        text,
  stage           text NOT NULL,
  stage_since     timestamptz,
  rep             text,
  close_date      date,
  crm_created_at  timestamptz NOT NULL,
  closed          boolean NOT NULL DEFAULT false,
  -- What the mail says, refreshed with each brief so the deal list does not read every message.
  last_in_at      timestamptz,
  last_out_at     timestamptz,
  buyers          int NOT NULL DEFAULT 0,
  -- brief_after: when to write the next brief; while one is being written, when to give up on that worker.
  -- brief_run goes up with each claim and each change, so a brief written from older mail is never saved over newer news.
  brief_after     timestamptz,
  brief_run       int NOT NULL DEFAULT 0,
  brief_attempts  int NOT NULL DEFAULT 0,
  UNIQUE (connection_id, crm_id)
);
CREATE INDEX deals_open_idx ON deals (api_key_id, amount DESC NULLS LAST, id) WHERE NOT closed;
CREATE INDEX deals_brief_idx ON deals (brief_after) WHERE brief_after IS NOT NULL;

CREATE TABLE deal_contacts (
  deal_id  bigint NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  email    text NOT NULL,
  name     text,
  PRIMARY KEY (deal_id, email)
);
CREATE INDEX deal_contacts_email_idx ON deal_contacts (email);

-- Changes to the CRM record seen between syncs: a close date that keeps moving is a risk the CRM does not show.
CREATE TABLE deal_changes (
  id       bigserial PRIMARY KEY,
  deal_id  bigint NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  field    text NOT NULL CHECK (field IN ('stage', 'amount', 'close_date')),
  old      text,
  new      text,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_changes_deal_idx ON deal_changes (deal_id, id);

-- Only mail with a deal's contacts is stored. message_key is the RFC Message-ID, so a mail in two reps' mailboxes is
-- stored once.
CREATE TABLE messages (
  id             bigserial PRIMARY KEY,
  api_key_id     bigint NOT NULL REFERENCES api_keys(id),
  connection_id  bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  message_key    text NOT NULL,
  from_email     text NOT NULL,
  from_name      text,
  from_us        boolean NOT NULL,
  subject        text NOT NULL,
  body           text NOT NULL,
  sent_at        timestamptz NOT NULL,
  UNIQUE (api_key_id, message_key)
);
CREATE INDEX messages_connection_idx ON messages (connection_id);

CREATE TABLE message_people (
  message_id  bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  email       text NOT NULL,
  PRIMARY KEY (email, message_id)
);
CREATE INDEX message_people_message_idx ON message_people (message_id);

-- Contacts whose past mail has been read from a mailbox. A contact added to a deal later is read on the next sync.
CREATE TABLE gmail_backfills (
  connection_id  bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  email          text NOT NULL,
  PRIMARY KEY (connection_id, email)
);

-- Call notes and transcripts, posted by the team or their call recorder.
CREATE TABLE notes (
  id           bigserial PRIMARY KEY,
  deal_id      bigint NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  title        text NOT NULL,
  body         text NOT NULL,
  occurred_at  timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notes_deal_idx ON notes (deal_id, occurred_at DESC);

CREATE TABLE briefs (
  deal_id     bigint PRIMARY KEY REFERENCES deals(id) ON DELETE CASCADE,
  body        jsonb NOT NULL,
  made_by     text NOT NULL CHECK (made_by IN ('claude', 'rules')),
  -- Statements left out because their quote was not in the source they cited.
  dropped     int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- A person's answer to a step or a flag. Briefs are rewritten as mail arrives, so it is matched by source and quote.
CREATE TABLE decisions (
  id          bigserial PRIMARY KEY,
  deal_id     bigint NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  item        text NOT NULL CHECK (item IN ('step', 'risk')),
  source      text NOT NULL,
  quote       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deal_id, item, source, quote)
);
