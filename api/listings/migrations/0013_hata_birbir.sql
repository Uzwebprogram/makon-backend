-- hata.uz and birbir.uz ads (see operations 0009).
ALTER TABLE listings.post DROP CONSTRAINT IF EXISTS post_source_check;
ALTER TABLE listings.post ADD CONSTRAINT post_source_check
  CHECK (source IN ('telegram', 'olx', 'joymee', 'johny', 'uybor', 'realt24', 'myijara', 'realting', 'hata', 'birbir'));
ALTER TABLE listings.candidate DROP CONSTRAINT IF EXISTS candidate_source_check;
ALTER TABLE listings.candidate ADD CONSTRAINT candidate_source_check
  CHECK (source IN ('olx', 'joymee', 'johny', 'uybor', 'realt24', 'myijara', 'realting', 'hata', 'birbir'));
