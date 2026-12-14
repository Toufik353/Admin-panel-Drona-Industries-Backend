-- Ordering, dealer credit, levels and benefits used by the dealer mobile app.

ALTER TABLE dealers
  ADD COLUMN credit_limit numeric(14, 2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0);

-- One row of company-wide settings.
CREATE TABLE app_settings (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  gst_percent  numeric(5, 2) NOT NULL DEFAULT 18 CHECK (gst_percent >= 0 AND gst_percent <= 50),
  credit_days  integer NOT NULL DEFAULT 30 CHECK (credit_days BETWEEN 1 AND 365),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid REFERENCES admin_users (id) ON DELETE SET NULL
);
INSERT INTO app_settings DEFAULT VALUES;

-- Dealer levels. A dealer's level is the highest one whose minimum purchase they have reached.
CREATE TABLE dealer_levels (
  key           text PRIMARY KEY,
  name          text NOT NULL,
  name_hi       text NOT NULL,
  position      integer NOT NULL UNIQUE,
  min_purchase  numeric(14, 2) NOT NULL CHECK (min_purchase >= 0)
);
-- Starting limits are the example figures from the dealer app design; change them under Rewards.
INSERT INTO dealer_levels (key, name, name_hi, position, min_purchase) VALUES
  ('bronze', 'Bronze', 'ब्रॉन्ज़', 1, 0),
  ('gold', 'Gold', 'गोल्ड', 2, 200000),
  ('platinum', 'Platinum', 'प्लैटिनम', 3, 750000);

CREATE TABLE benefits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  level_key       text NOT NULL REFERENCES dealer_levels (key),
  kind            text NOT NULL CHECK (kind IN ('gift', 'trip', 'voucher')),
  title           text NOT NULL,
  description     text,
  title_hi        text,
  description_hi  text,
  is_active       boolean NOT NULL DEFAULT true,
  position        integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE benefit_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealer_id     uuid NOT NULL REFERENCES dealers (id) ON DELETE CASCADE,
  benefit_id    uuid NOT NULL REFERENCES benefits (id) ON DELETE RESTRICT,
  status        text NOT NULL DEFAULT 'requested'
                CHECK (status IN ('requested', 'approved', 'delivered', 'rejected')),
  note          text,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  delivered_at  timestamptz,
  handled_by    uuid REFERENCES admin_users (id) ON DELETE SET NULL
);
-- A dealer can hold one live request per benefit; a rejected one may be requested again.
CREATE UNIQUE INDEX benefit_requests_live_key ON benefit_requests (dealer_id, benefit_id) WHERE status <> 'rejected';
CREATE INDEX benefit_requests_status_idx ON benefit_requests (status, requested_at DESC);

CREATE SEQUENCE order_no_seq START 10001;

CREATE TABLE orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no           text NOT NULL UNIQUE DEFAULT ('DR-' || nextval('order_no_seq')::text),
  dealer_id          uuid NOT NULL REFERENCES dealers (id) ON DELETE RESTRICT,
  price_list_id      uuid REFERENCES price_lists (id) ON DELETE SET NULL,
  price_list_number  text,
  status             text NOT NULL DEFAULT 'placed'
                     CHECK (status IN ('placed', 'confirmed', 'dispatched', 'delivered', 'cancelled')),
  subtotal           numeric(14, 2) NOT NULL,
  gst_percent        numeric(5, 2) NOT NULL,
  gst_amount         numeric(14, 2) NOT NULL,
  total              numeric(14, 2) NOT NULL,
  -- How the dealer intends to pay. Money is never collected by this system; an admin records receipt.
  payment_method     text NOT NULL CHECK (payment_method IN ('upi', 'credit', 'bank', 'cod')),
  payment_status     text NOT NULL DEFAULT 'due' CHECK (payment_status IN ('due', 'paid')),
  payment_due_on     date,
  paid_at            timestamptz,
  payment_note       text,
  dispatch_note      text,
  cancel_reason      text,
  placed_at          timestamptz NOT NULL DEFAULT now(),
  confirmed_at       timestamptz,
  dispatched_at      timestamptz,
  delivered_at       timestamptz,
  cancelled_at       timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_dealer_idx ON orders (dealer_id, placed_at DESC);
CREATE INDEX orders_status_idx ON orders (status, placed_at DESC);

-- Lines are a snapshot: later price list changes do not alter past orders.
CREATE TABLE order_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  position       integer NOT NULL,
  price_item_id  uuid,
  code           text,
  name           text NOT NULL,
  section_title  text NOT NULL,
  pack_size      text NOT NULL,
  quantity       integer NOT NULL CHECK (quantity > 0),
  unit_price     numeric(12, 2) NOT NULL,
  line_total     numeric(14, 2) NOT NULL
);
CREATE INDEX order_items_order_idx ON order_items (order_id, position);
