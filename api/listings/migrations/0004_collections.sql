-- Подборки и баннеры: what staff put in front of mini-app users. A collection is a saved feed filter
-- (the same query string the feed takes), so it stays current as listings come and go.
CREATE TABLE listings.collection (
  id bigserial PRIMARY KEY,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,60}$'),
  title_ru text NOT NULL,
  title_uz text,
  title_en text,
  subtitle_ru text,
  subtitle_uz text,
  subtitle_en text,
  query text NOT NULL DEFAULT '',
  cover text,
  sort int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  opens int NOT NULL DEFAULT 0,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE listings.banner (
  id bigserial PRIMARY KEY,
  title_ru text NOT NULL,
  title_uz text,
  title_en text,
  text_ru text,
  text_uz text,
  text_en text,
  image text,
  action text NOT NULL DEFAULT 'none' CHECK (action IN ('none', 'collection', 'path', 'url')),
  target text,
  placement text NOT NULL DEFAULT 'feed' CHECK (placement IN ('feed', 'map', 'radar')),
  langs text[] NOT NULL DEFAULT '{uz,ru,en}',
  starts_at timestamptz,
  ends_at timestamptz,
  experiment text,
  variant text,
  sort int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE listings.banner_stat (
  banner_id bigint NOT NULL REFERENCES listings.banner (id) ON DELETE CASCADE,
  day date NOT NULL DEFAULT current_date,
  views int NOT NULL DEFAULT 0,
  clicks int NOT NULL DEFAULT 0,
  PRIMARY KEY (banner_id, day)
);
