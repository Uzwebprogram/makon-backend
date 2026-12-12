/** One error catalogue for every service: code -> HTTP status, retryable flag, message in uz/ru/en. */
export type Lang = 'uz' | 'ru' | 'en';
export const LANGS: readonly Lang[] = ['uz', 'ru', 'en'];

type Entry = { status: number; retryable: boolean; message: Record<Lang, string> };
const e = (status: number, retryable: boolean, uz: string, ru: string, en: string): Entry => ({ status, retryable, message: { uz, ru, en } });

export const ERRORS = {
  VALIDATION_ERROR: e(400, false, "So'rov ma'lumotlari noto'g'ri", 'Неверные данные запроса', 'Invalid request data'),
  AUTH_REQUIRED: e(401, false, 'Avval tizimga kiring', 'Нужно войти', 'Sign in first'),
  AUTH_INVALID_TOKEN: e(401, false, 'Sessiya tugagan, qaytadan kiring', 'Сессия истекла, войдите снова', 'Session expired, sign in again'),
  SESSION_REVOKED: e(401, false, 'Seans boshqa qurilmada yakunlangan', 'Сеанс завершён на другом устройстве', 'The session was ended on another device'),
  TELEGRAM_INIT_DATA_INVALID: e(401, false, "Telegram ma'lumotlari tasdiqlanmadi", 'Данные Telegram не прошли проверку', 'Telegram data could not be verified'),
  ACCOUNT_BLOCKED: e(403, false, 'Hisobingiz bloklangan', 'Ваш аккаунт заблокирован', 'Your account is blocked'),
  FORBIDDEN: e(403, false, "Bu amal uchun huquq yo'q", 'Нет прав на это действие', 'You are not allowed to do this'),
  NOT_FOUND: e(404, false, 'Topilmadi', 'Не найдено', 'Not found'),
  METHOD_NOT_ALLOWED: e(405, false, "Bu usul qo'llab-quvvatlanmaydi", 'Метод не поддерживается', 'Method not allowed'),
  PHONE_NOT_VERIFIED: e(400, false, 'Telefon raqami tasdiqlanmadi', 'Номер телефона не подтверждён', 'Phone number not confirmed'),
  PHONE_TAKEN: e(409, false, 'Bu raqam boshqa hisobga bog‘langan', 'Этот номер уже привязан к другому аккаунту', 'This number is linked to another account'),
  REGISTRATION_REQUIRED: e(403, false, 'Avval ro‘yxatdan o‘ting', 'Сначала пройдите регистрацию', 'Register first'),
  LOGIN_PHONE_UNKNOWN: e(404, false, "Bu raqam Kalito'da ro'yxatdan o'tmagan. Avval mini-ilovada ro'yxatdan o'ting", 'Этот номер не зарегистрирован в Kalito. Сначала зарегистрируйтесь в мини-приложении', 'This number is not registered in Kalito. Register in the mini-app first'),
  LOGIN_CODE_INVALID: e(400, false, "Kod noto'g'ri", 'Неверный код', 'Wrong code'),
  LOGIN_EXPIRED: e(410, false, 'Kirish vaqti tugadi, qaytadan boshlang', 'Время входа истекло, начните заново', 'Sign-in expired, start again'),
  LOGIN_DENIED: e(403, false, 'Kirish Telegram’da rad etildi', 'Вход отклонён в Telegram', 'Sign-in was declined in Telegram'),
  BOT_UNREACHABLE: e(409, false, "Bot sizga yoza olmayapti: botni oching va Start bosing", 'Бот не может вам написать: откройте бота и нажмите «Старт»', 'The bot cannot message you: open the bot and press Start'),
  TELEGRAM_LOGIN_OFF: e(503, false, 'Telegram orqali kirish sozlanmagan', 'Вход через Telegram не настроен', 'Telegram login is not configured'),
  CONFLICT: e(409, false, "Holat o'zgargan, sahifani yangilang", 'Состояние изменилось, обновите страницу', 'State changed, reload the page'),
  ALREADY_EXISTS: e(409, false, 'Bunday yozuv allaqachon bor', 'Такая запись уже есть', 'This record already exists'),
  IDEMPOTENCY_CONFLICT: e(422, false, "Bu kalit boshqa so'rov uchun ishlatilgan", 'Этот ключ уже использован для другого запроса', 'This key was used for another request'),
  OFFER_QUOTA_EXCEEDED: e(429, false, 'Bugungi takliflar limiti tugadi', 'Квота предложений на сегодня исчерпана', "Today's offer quota is used up"),
  REQUEST_LIMIT_REACHED: e(409, false, "Faol so'rovlar soni chegarasiga yetdingiz", 'Достигнут лимит активных запросов', 'Active request limit reached'),
  RATE_LIMITED: e(429, true, "Juda ko'p so'rov, birozdan keyin urinib ko'ring", 'Слишком много запросов, попробуйте позже', 'Too many requests, try again later'),
  INTERNAL_ERROR: e(500, true, 'Ichki xatolik', 'Внутренняя ошибка', 'Internal error'),
  SERVICE_UNAVAILABLE: e(503, true, 'Xizmat vaqtincha ishlamayapti', 'Сервис временно недоступен', 'Service temporarily unavailable'),
} satisfies Record<string, Entry>;
export type ErrorCode = keyof typeof ERRORS;

export class Fail extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly retryAfter?: number;
  constructor(code: ErrorCode, details: Record<string, unknown> = {}, retryAfter?: number) {
    super(code);
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

/** Picks uz/ru/en from Accept-Language (q-values respected); default uz. */
export function negotiate(header: string | undefined): Lang {
  if (!header) return 'uz';
  const items = header.split(',').map((part, i) => {
    const [tag, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
    return { lang: tag.split('-')[0], q: q ? Number(q.slice(2)) || 0 : 1, i };
  }).sort((a, b) => b.q - a.q || a.i - b.i);
  for (const it of items) if ((LANGS as readonly string[]).includes(it.lang)) return it.lang as Lang;
  return 'uz';
}

export function errorBody(code: ErrorCode, lang: Lang, requestId: string, details: Record<string, unknown> = {}) {
  const x = ERRORS[code];
  return { error: { code, message: x.message[lang], details, request_id: requestId, retryable: x.retryable } };
}
