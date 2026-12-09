-- 2026-12-09: OLX answers 403 to our server. Paused until OLX gives permission (API access or partnership).
-- Staff can switch it back on in the admin panel (Парсеры) once that is settled.
UPDATE operations.parser SET status = 'paused' WHERE site = 'olx';
