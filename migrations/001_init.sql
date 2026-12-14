CREATE EXTENSION IF NOT EXISTS citext;

-- Owners and administrators of the portal -----------------------------------
CREATE TABLE admin_users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  email           citext NOT NULL UNIQUE,
  password_hash   text,
  role            text NOT NULL CHECK (role IN ('owner', 'admin')),
  is_active       boolean NOT NULL DEFAULT true,
  token_version   integer NOT NULL DEFAULT 0,
  last_login_at   timestamptz,
  created_by      uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Dealers who sign in to the mobile application ------------------------------
CREATE SEQUENCE dealer_code_seq START 1;

CREATE TABLE dealers (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealer_code           text NOT NULL UNIQUE
                        DEFAULT ('DLR-' || lpad(nextval('dealer_code_seq')::text, 5, '0')),
  -- personal
  full_name             text NOT NULL,
  contact_person        text NOT NULL,
  mobile                text NOT NULL,
  email                 citext NOT NULL,
  photo_file            text,
  photo_mime            text,
  -- business
  business_name         text NOT NULL,
  business_type         text NOT NULL,
  registration_number   text,
  gst_number            text,
  address               text NOT NULL,
  city                  text NOT NULL,
  state                 text NOT NULL,
  pin_code              text NOT NULL,
  country               text NOT NULL DEFAULT 'India',
  -- account
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'active', 'inactive', 'suspended')),
  status_reason         text,
  status_changed_at     timestamptz,
  password_hash         text,
  must_change_password  boolean NOT NULL DEFAULT false,
  token_version         integer NOT NULL DEFAULT 0,
  assigned_admin_id     uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  last_login_at         timestamptz,
  activated_at          timestamptz,
  -- additional
  notes                 text,
  internal_remarks      text,
  created_by            uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dealers_mobile_key UNIQUE (mobile),
  CONSTRAINT dealers_email_key UNIQUE (email)
);

CREATE UNIQUE INDEX dealers_gst_number_key ON dealers (gst_number) WHERE gst_number IS NOT NULL;
CREATE INDEX dealers_status_idx ON dealers (status);
CREATE INDEX dealers_state_city_idx ON dealers (state, city);
CREATE INDEX dealers_created_at_idx ON dealers (created_at DESC);

CREATE TABLE dealer_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealer_id      uuid NOT NULL REFERENCES dealers (id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('document', 'attachment')),
  label          text,
  original_name  text NOT NULL,
  stored_name    text NOT NULL,
  mime           text NOT NULL,
  size_bytes     integer NOT NULL,
  uploaded_by    uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dealer_documents_dealer_idx ON dealer_documents (dealer_id);

-- Sessions and single-use tokens (only hashes are stored) --------------------
CREATE TABLE refresh_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type  text NOT NULL CHECK (subject_type IN ('admin', 'dealer')),
  subject_id    uuid NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  user_agent    text,
  ip            text,
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_subject_idx ON refresh_tokens (subject_type, subject_id);

CREATE TABLE one_time_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type  text NOT NULL CHECK (subject_type IN ('admin', 'dealer')),
  subject_id    uuid NOT NULL,
  purpose       text NOT NULL CHECK (purpose IN ('invite', 'reset')),
  token_hash    text NOT NULL UNIQUE,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_by    uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX one_time_tokens_subject_idx ON one_time_tokens (subject_type, subject_id);

-- Audit trail -----------------------------------------------------------------
CREATE TABLE audit_logs (
  id           bigserial PRIMARY KEY,
  actor_type   text NOT NULL CHECK (actor_type IN ('admin', 'dealer', 'system')),
  actor_id     uuid,
  actor_label  text,
  action       text NOT NULL,
  dealer_id    uuid REFERENCES dealers (id) ON DELETE SET NULL,
  summary      text NOT NULL,
  changes      jsonb,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);
CREATE INDEX audit_logs_dealer_idx ON audit_logs (dealer_id, created_at DESC);
CREATE INDEX audit_logs_action_idx ON audit_logs (action);

-- Price lists shown to dealers -------------------------------------------------
CREATE TABLE price_lists (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  list_number      text NOT NULL,
  title            text,
  company          text,
  effective_from   date NOT NULL,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  terms            jsonb NOT NULL DEFAULT '[]',
  source_filename  text,
  source_sheet     text,
  created_by       uuid REFERENCES admin_users (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  published_at     timestamptz,
  published_by     uuid REFERENCES admin_users (id) ON DELETE SET NULL
);
CREATE INDEX price_lists_current_idx ON price_lists (status, effective_from DESC);

CREATE TABLE price_sections (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  price_list_id  uuid NOT NULL REFERENCES price_lists (id) ON DELETE CASCADE,
  position       integer NOT NULL,
  title          text NOT NULL,
  description    text,
  pack_sizes     jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX price_sections_list_idx ON price_sections (price_list_id, position);

CREATE TABLE price_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section_id  uuid NOT NULL REFERENCES price_sections (id) ON DELETE CASCADE,
  position    integer NOT NULL,
  kind        text NOT NULL DEFAULT 'item' CHECK (kind IN ('item', 'heading')),
  code        text,
  name        text NOT NULL,
  prices      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX price_items_section_idx ON price_items (section_id, position);
