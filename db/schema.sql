-- Tent Rental Billing — PostgreSQL schema (safe to run on every start)

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  role          TEXT NOT NULL UNIQUE CHECK (role IN ('owner','staff')),
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  id        INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  biz       TEXT NOT NULL DEFAULT 'My Tent House',
  addr      TEXT NOT NULL DEFAULT '',
  phone     TEXT NOT NULL DEFAULT '',
  gstin     TEXT NOT NULL DEFAULT '',
  gst_on    BOOLEAN NOT NULL DEFAULT false,
  gst_rate  NUMERIC(5,2) NOT NULL DEFAULT 18,
  terms     TEXT NOT NULL DEFAULT 'Items to be returned in good condition by the end date.'
);

CREATE TABLE IF NOT EXISTS items (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  category   TEXT NOT NULL DEFAULT '',
  total_qty  INT NOT NULL DEFAULT 0 CHECK (total_qty >= 0),
  rate       NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (rate >= 0),
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS bill_seq;

CREATE TABLE IF NOT EXISTS bills (
  id             SERIAL PRIMARY KEY,
  seq            INT NOT NULL DEFAULT nextval('bill_seq'),
  bill_no        TEXT NOT NULL UNIQUE,
  customer_name  TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_addr  TEXT NOT NULL DEFAULT '',
  notes          TEXT NOT NULL DEFAULT '',
  start_date     DATE NOT NULL,
  end_date       DATE NOT NULL,
  days           INT NOT NULL,
  subtotal       NUMERIC(12,2) NOT NULL,
  discount       NUMERIC(12,2) NOT NULL DEFAULT 0,
  gst_on         BOOLEAN NOT NULL DEFAULT false,
  gst_rate       NUMERIC(5,2) NOT NULL DEFAULT 0,
  gst            NUMERIC(12,2) NOT NULL DEFAULT 0,
  total          NUMERIC(12,2) NOT NULL,
  advance        NUMERIC(12,2) NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','returned','cancelled')),
  created_by     TEXT NOT NULL,
  edited_by      TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  returned_at    TIMESTAMPTZ,
  cancelled_at   TIMESTAMPTZ,
  CHECK (end_date >= start_date)
);

CREATE TABLE IF NOT EXISTS bill_lines (
  id        SERIAL PRIMARY KEY,
  bill_id   INT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  item_id   INT REFERENCES items(id) ON DELETE SET NULL,
  item_name TEXT NOT NULL,
  qty       INT NOT NULL CHECK (qty > 0),
  rate      NUMERIC(12,2) NOT NULL,
  amount    NUMERIC(12,2) NOT NULL
);

CREATE INDEX IF NOT EXISTS bills_status_dates ON bills (status, start_date, end_date);
CREATE INDEX IF NOT EXISTS bill_lines_bill ON bill_lines (bill_id);
CREATE INDEX IF NOT EXISTS bill_lines_item ON bill_lines (item_id);
