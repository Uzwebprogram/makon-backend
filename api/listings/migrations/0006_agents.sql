-- Наши риелторы: Kalito's own realtors. A collected listing that a realtor posted is handed to one of them,
-- and clients reach that listing through our realtor's contact instead of the original poster's.
-- Staff add the real people here (name, phone); nothing is seeded.
CREATE TABLE listings.agent (
  id serial PRIMARY KEY,
  name text NOT NULL,
  phone text NOT NULL,
  telegram text,
  photo text,
  note text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE listings.listing ADD COLUMN agent_id int REFERENCES listings.agent (id) ON DELETE SET NULL;
CREATE INDEX listing_agent_idx ON listings.listing (agent_id) WHERE agent_id IS NOT NULL;
