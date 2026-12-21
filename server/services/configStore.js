//configStore - Работа с файловой системой
//Создание, чтение и запись файлов

const fs = require('fs').promises; // Используем асинхронные методы
const path = require('path');
const cfg = require('./authConfig'); // загружает conf.env (envLoader)
const dataDir = require('./envLoader.js').dataDir();
const logger = require('./logger.js');
logger.initLogging();

logger.logDevMessage(`[ConfigStore] - каталог конфигураций: ${path.resolve(dataDir)}`);
// Объявляем кэш файлов
const fileCache = new Map();

// dID и имя конфига становятся частью имени файла, поэтому допускаем только
// безопасный алфавит (cfg.isValidDID): никаких '/', '..' и прочих разделителей.
const CONFIG_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function resolveConfigPath(dID, typeConfig) {
  if (!cfg.isValidDID(dID)) throw storeError('BAD_DID', 'Недопустимый dID');
  if (typeof typeConfig !== 'string' || !CONFIG_NAME_RE.test(typeConfig)) {
    throw storeError('BAD_CONFIG_NAME', 'Недопустимое имя конфигурации');
  }
  const suffix = (typeConfig === 'config') ? '' : `_${typeConfig}`;
  return path.join(dataDir, `${dID}${suffix}.json`);
}

// Все файлы конфигураций лежат прямо в DATA_DIR — запись в другое место запрещена
function assertInsideDataDir(filePath) {
  if (path.dirname(path.resolve(filePath)) !== path.resolve(dataDir)) {
    throw storeError('BAD_PATH', 'Запись вне каталога данных запрещена');
  }
}

// Общая функция для проверки/создания директории
async function ensureDataDir() {
    try {
        await fs.access(dataDir);
    } catch (err) {
        if (err.code === 'ENOENT') {
            await fs.mkdir(dataDir, { recursive: true });
            logger.logDevMessage(`[ConfigStore] - 📂 Создана директория: ${dataDir}`);
        } else {
            throw err;
        }
    }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Кэш — единственный источник актуального состояния файла. Обработчики читают объект из кэша,
// меняют его на месте и сразу (синхронно) запрашивают запись. Поэтому объект в кэше не заменяется
// новым, а обновляется на месте: иначе обработчик, получивший объект до замены, менял бы
// устаревшую копию и его запись затирала бы чужие изменения (потеря обновлений).
function updateCache(filePath, value) {
    const cur = fileCache.get(filePath);
    if (cur === value) return cur;
    if (isPlainObject(cur) && isPlainObject(value)) {
        for (const k of Object.keys(cur)) delete cur[k];
        Object.assign(cur, value);
        return cur;
    }
    fileCache.set(filePath, value);
    return value;
}

// Записи в один файл выполняются строго по очереди, у каждой свой временный файл:
// иначе параллельные записи (пачка команд от Vue, данные Modbus/NodeRED)
// делили один .tmp, и вторая падала на rename с ENOENT.
const writeChains = new Map();
let tmpSeq = 0;

async function writeNow(filePath, content) {
    await ensureDataDir();
    const tempPath = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
    try {
        await fs.writeFile(tempPath, content);
        await fs.rename(tempPath, filePath);
    } catch (err) {
        // Не оставляем мусор (например, при переполненном диске)
        try { await fs.unlink(tempPath); } catch { /* временного файла может не быть */ }
        throw err;
    }
}

async function writeFileSafely(filePath, content) {
    assertInsideDataDir(filePath);
    logger.logDevMessage(`[ConfigStore] - writeFileSafely - записываем ${filePath}`);
    // Кэш обновляется в момент запроса записи (в порядке запросов), а не по её завершении
    updateCache(filePath, JSON.parse(content));

    const prev = writeChains.get(filePath) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => writeNow(filePath, content));
    writeChains.set(filePath, run);
    try {
        await run;
    } finally {
        if (writeChains.get(filePath) === run) writeChains.delete(filePath);
    }
}

// Отложенная запись (значения датчиков, services/messageStore.js): объект в кэше уже изменён и сразу
// виден всем читателям (приложение, уведомления, Telegram, автоматика); на диск файл пишется одной записью
// раз в CONFIG_FLUSH_SEC (flushDirty по таймеру serverapp.js и при остановке сервера) — меньше износ SD-карты.
// Прямая запись (writeFileSafely) пишет весь объект кэша, отложенные значения в ней тоже сохраняются.
const dirty = new Set();

function markDirty(filePath) {
    assertInsideDataDir(filePath);
    dirty.add(filePath);
}

async function flushDirty() {
    const paths = [...dirty];
    dirty.clear();
    let written = 0;
    let failed = 0;
    for (const filePath of paths) {
        if (!fileCache.has(filePath)) continue;
        try {
            await writeFileSafely(filePath, JSON.stringify(fileCache.get(filePath), null, 2));
            written++;
        } catch (err) {
            dirty.add(filePath); // повторим при следующей записи
            failed++;
            logger.logErrorMessage(`[ConfigStore] - flushDirty - ${filePath}: ${err.message}`);
        }
    }
    return { written, failed };
}

const dirtyCount = () => dirty.size;

// notification        — <dID>_notification.json: условия уведомлений (services/notificationStore.js)
// notification_status — <dID>_notification_status.json: статусы уведомлений (ON/OFF, флаг прочтения)
// camera_alerts       — <dID>_camera_alerts.json: что делать при движении в кадре (services/cameraAlertStore.js)
// titles              — <dID>_titles.json: свои названия параметров (services/paramTitleService.js)
// telegram_menu       — <dID>_telegram_menu.json: что видно в меню Telegram-бота (services/telegramMenuService.js)
const CONFIG_TYPES = ['config', 'schedules', 'statistics', 'notification', 'notification_status', 'scenarios', 'devices', 'modes', 'camera_alerts', 'titles', 'telegram_menu', 'regulators'];

async function readFileSafely(dID, typeConfig = 'config') {
    if (!CONFIG_TYPES.includes(typeConfig)) {
        throw new Error(`Неизвестный тип конфигурации: ${typeConfig}`);
    }
    const filePath = resolveConfigPath(dID, typeConfig);

    // Проверяем кэш (без обращения к диску: чтение из кэша идёт на каждое значение датчика)
    if (fileCache.has(filePath)) {
        return { data: fileCache.get(filePath), dataDir, filePath };
    }

    await ensureDataDir();
    logger.logDevMessage(`[ConfigStore] - readFileSafely - читаем с диска ${filePath}`);
    try {
        const fileData = await fs.readFile(filePath, 'utf8');
        // Пока шло чтение, файл мог попасть в кэш (параллельный запрос или запись) — берём кэш
        if (fileCache.has(filePath)) return { data: fileCache.get(filePath), dataDir, filePath };
        const data = JSON.parse(fileData);
        fileCache.set(filePath, data);
        return { data, dataDir, filePath };
    } catch (error) {
        let initData;
        
        if (error.code === 'ENOENT') {
            // Файл не существует - создаем новый
            if (typeConfig === 'config') {
                initData = { 
                    init: { 
                        title: "", 
                        dID, 
                        limits: { 
                            Default: { low: 8, high: 36, step: 1 }, 
                            Temp: { low: 8, high: 36, step: 0.5 },
                            CurSetpoint: { low: 8,  high: 36,  step: 0.5 }, 
                            Hum: { low: 14, high: 60, step: 1 },
                            Actuator: { low: 0, high: 100, step: 0.1 },
                            Bool: { low: false, high: true, step: 1 },
                            Switch: {high: 1, low: 0, step: 1},
                            Status: { low: 0,  high: 10, step: 1 }, 
                            hours: { low: 0, high: 23, step: 1 },
                            minutes: { low: 0, high: 59, step: 1 },
                        }
                    }
                };
            } else {
                initData = {};
            }
            logger.logInfoMessage(`[ConfigStore] - конфигурация ${typeConfig} отсутствует, создаём ${filePath}`);
            // Параллельный запрос мог уже создать файл — не перезаписываем
            if (fileCache.has(filePath)) return { data: fileCache.get(filePath), dataDir, filePath };
            await writeFileSafely(filePath, JSON.stringify(initData, null, 2));
            return { data: fileCache.get(filePath), dataDir, filePath };
            
        } else if (error instanceof SyntaxError) {
            // Ошибка парсинга JSON
            logger.logErrorMessage(`[ConfigStore] - Ошибка парсинга файла ${filePath}: ${error.message}`);
            
            if (typeConfig === 'config') {
                initData = { init: { title: "", dID } };
            } else if (typeConfig === 'schedules') {
                initData = {};
            } else {
                initData = {};
            }
            
            logger.logErrorMessage(`[ConfigStore] - восстанавливаем повреждённый файл ${filePath}`);
            if (fileCache.has(filePath)) return { data: fileCache.get(filePath), dataDir, filePath };
            await writeFileSafely(filePath, JSON.stringify(initData, null, 2));
            return { data: fileCache.get(filePath), dataDir, filePath };
        } else {
            throw error;
        }
    }
};


// Чтение без создания: файла нет — null (конфигурация уведомлений «не существует», пока не создано
// ни одного уведомления). Битый JSON — ошибка: файл с данными пользователя не перезаписываем.
async function readFileIfExists(dID, typeConfig) {
    if (!CONFIG_TYPES.includes(typeConfig)) {
        throw new Error(`Неизвестный тип конфигурации: ${typeConfig}`);
    }
    const filePath = resolveConfigPath(dID, typeConfig);
    if (fileCache.has(filePath)) return { data: fileCache.get(filePath), dataDir, filePath };
    let raw;
    try {
        raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    const data = JSON.parse(raw);
    fileCache.set(filePath, data);
    return { data, dataDir, filePath };
}

module.exports = {
  writeFileSafely, readFileSafely, readFileIfExists, fileCache, resolveConfigPath, CONFIG_TYPES,
  markDirty, flushDirty, dirtyCount,
};