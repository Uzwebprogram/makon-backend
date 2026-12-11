-- Runs cut off by a server restart were stored as 'failed' and made healthy parsers look broken.
-- They are now 'stopped'; move the old ones too.
UPDATE operations.parser_run
   SET status = 'stopped', error_sample = 'Прерван: сервер парсеров перезапускался'
 WHERE status = 'failed' AND error_sample = 'Обработчик перестал отвечать (перезапуск сервера?)';
