CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,
  password_hash text,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id   text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet      text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens jsonb NOT NULL DEFAULT '[]',
  city      text NOT NULL,
  address   text NOT NULL,
  lat       double precision NOT NULL,
  lng       double precision NOT NULL,
  budget    integer CHECK (budget > 0)
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp','eval')),
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
  description text NOT NULL, -- untrusted: never leaves the database (see catalog.ts)
  lat double precision NOT NULL, lng double precision NOT NULL,
  rating double precision NOT NULL, open_hours text NOT NULL,
  is_open boolean NOT NULL, price_band integer NOT NULL
);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id),
  name text NOT NULL, veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly boolean NOT NULL, spice_level integer NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens jsonb, -- NULL means unknown and is blocked for anyone with an allergy
  price integer NOT NULL CHECK (price > 0), prep_minutes integer NOT NULL, rating double precision NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(city);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS carts (
  user_id         text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   text NOT NULL REFERENCES restaurants(id),
  extra_allergens jsonb NOT NULL DEFAULT '[]', -- limits stated for this order only
  extra_diet      text
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id  text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  PRIMARY KEY (user_id, dish_id)
);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  total integer NOT NULL, address text NOT NULL, eta_minutes integer NOT NULL,
  placed_at timestamptz NOT NULL, cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS order_items (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id),
  name text NOT NULL, unit_price integer NOT NULL, quantity integer NOT NULL,
  PRIMARY KEY (order_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id_hash    text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash  text NOT NULL,
  stage      integer NOT NULL CHECK (stage IN (1, 2)),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE TABLE IF NOT EXISTS conversations (
  user_id  text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  messages jsonb NOT NULL DEFAULT '[]',
  state    jsonb NOT NULL DEFAULT '{}'
);
