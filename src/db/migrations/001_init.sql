-- 001_init: core schema for Tomato Live. gen_random_uuid() is built in since Postgres 13.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid UNIQUE REFERENCES users(id),
  name       text NOT NULL DEFAULT 'Restaurant',
  lat        double precision NOT NULL,
  lng        double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE riders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid UNIQUE REFERENCES users(id),
  capacity      integer NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_orders integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- The database itself refuses to over-assign a rider.
  CONSTRAINT riders_capacity_bound CHECK (active_orders BETWEEN 0 AND capacity)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL DEFAULT 'PLACED' CHECK (
                     status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID')),
  total            numeric(12, 2) NOT NULL CHECK (total >= 0),
  items            jsonb NOT NULL DEFAULT '[]'::jsonb,
  drop_lat         double precision NOT NULL,
  drop_lng         double precision NOT NULL,
  surge_multiplier numeric(4, 2) NOT NULL DEFAULT 1.0,
  delay_reason     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_status_idx ON orders (status);
CREATE INDEX orders_customer_idx ON orders (customer_id);

-- Timeline of every state change; tracking, AI support and delay classification read this.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor       text,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid REFERENCES orders(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One live offer per order, enforced by the database even under parallel dispatch.
  CONSTRAINT offers_one_live_per_order UNIQUE (order_id, rider_id)
);
CREATE UNIQUE INDEX offers_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';

CREATE TABLE payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid REFERENCES orders(id),
  amount      numeric(12, 2),
  received_at timestamptz NOT NULL DEFAULT now()
);
