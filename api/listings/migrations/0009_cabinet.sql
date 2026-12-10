-- Кабинет риелтора: views, contact opens and favourites of own listings per day, for the charts.
CREATE TABLE listings.listing_day (
  listing_id bigint NOT NULL REFERENCES listings.listing (id),
  day date NOT NULL DEFAULT current_date,
  views int NOT NULL DEFAULT 0,
  contacts int NOT NULL DEFAULT 0,
  favorites int NOT NULL DEFAULT 0,
  PRIMARY KEY (listing_id, day)
);
CREATE INDEX listing_day_day_idx ON listings.listing_day (day);
