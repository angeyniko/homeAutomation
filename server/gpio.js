// gpio.js
// Управление GPIO через sysfs (/sys/class/gpio): экспорт пинов, направление, запись выходов,
// опрос входов с дебаунсом. Пины устройства задаются в gpioConf.json по DEVICE_NAME,
// распиновка Orange Pi — в description.txt. Включается MANAGE_DOOR=true.
'use strict';

const fs = require('fs');
const logger = require('./services/logger.js');

class GpioManager {
  constructor(deviceName, configPath) {
    this.deviceName = deviceName;
    this.configPath = configPath;
    this.config = this.loadConfig();
    if (this.config) {
      this.deviceConfig = this.initializeGpio();
    } else {
      this.deviceConfig = null;
    }
    this.watchers = []; // Для хранения функций остановки отслеживания
    this.readFailing = new Set(); // пины, ошибка чтения которых уже записана в лог
  }

  // Загрузка конфигурации из файла
  loadConfig() {
    try {
      const gpioConfigFile = fs.readFileSync(this.configPath, 'utf8');
      return JSON.parse(gpioConfigFile);
    } catch (err) {
      logger.logErrorMessage(`[GPIO] - ошибка чтения ${this.configPath}: ${err.message}`);
      return null;
    }
  }

  // Инициализация GPIO на основе конфигурации
  initializeGpio() {
    const deviceConfig = this.config[this.deviceName];
    if (!deviceConfig) {
      logger.logErrorMessage(`[GPIO] - конфигурация для устройства "${this.deviceName}" не найдена`);
      return null;
    }
    return deviceConfig;
  }

  gpioSetDirection(pin, direction) {
    const directionPath = `/sys/class/gpio/gpio${pin}/direction`;
    try {
      fs.writeFileSync(directionPath, direction);
      logger.logDevMessage(`[GPIO] - направление GPIO ${pin}: "${direction}"`);
    } catch (err) {
      logger.logErrorMessage(`[GPIO] - ошибка настройки направления GPIO ${pin}: ${err.message}`);
    }
  }

  gpioExport(pin) {
    try {
      fs.writeFileSync('/sys/class/gpio/export', pin.toString());
      logger.logDevMessage(`[GPIO] - GPIO ${pin} экспортирован`);
    } catch (err) {
      logger.logErrorMessage(`[GPIO] - ошибка экспорта GPIO ${pin}: ${err.message}`);
    }
  }

  // Освобождение GPIO
  cleanupGpio() {
    if (!this.deviceConfig) return;

    // Освобождение всех пинов
    this.deviceConfig.outputPins.concat(this.deviceConfig.inputPins).forEach(pin => {
      try {
        if (fs.existsSync(`/sys/class/gpio/gpio${pin}`)) {
          fs.writeFileSync('/sys/class/gpio/unexport', pin.toString());
          logger.logDevMessage(`[GPIO] - GPIO ${pin} освобождён`);
        } else {
          logger.logDevMessage(`[GPIO] - GPIO ${pin} уже освобождён или не существует`);
        }
      } catch (err) {
        logger.logErrorMessage(`[GPIO] - ошибка освобождения GPIO ${pin}: ${err.message}`);
      }
    });
  }

  // Настройка выходных пинов
  setupOutputPins() {
    if (!this.deviceConfig) return;

    this.deviceConfig.outputPins.forEach(pin => {
      this.gpioExport(pin);
      this.gpioSetDirection(pin, 'out');
      logger.logInfoMessage(`[GPIO] - GPIO ${pin} настроен как выход`);
    });
  }

  // Настройка входных пинов
  setupInputPins() {
    if (!this.deviceConfig) return;

    this.deviceConfig.inputPins.forEach(pin => {
      this.gpioExport(pin);
      this.gpioSetDirection(pin, 'in');
      logger.logInfoMessage(`[GPIO] - GPIO ${pin} настроен как вход`);
    });
  }

  // Установка значения на выходном пине
  writePin(pin, value) {
    const valuePath = `/sys/class/gpio/gpio${pin}/value`;
    try {
      if (fs.existsSync(`/sys/class/gpio/gpio${pin}`)) {
        fs.writeFileSync(valuePath, value.toString());
        logger.logInfoMessage(`[GPIO] - GPIO ${pin} установлен в ${value}`);
      } else {
        logger.logErrorMessage(`[GPIO] - GPIO ${pin} не существует или не экспортирован`);
      }
    } catch (err) {
      logger.logErrorMessage(`[GPIO] - ошибка записи GPIO ${pin}: ${err.message}`);
    }
  }

  // Чтение значения с входного пина. Вызывается опросом раз в 500 мс, поэтому успешное чтение
  // не логируется, а ошибка пишется один раз — до следующего успешного чтения этого пина.
  readPin(pin) {
    const valuePath = `/sys/class/gpio/gpio${pin}/value`;
    try {
      if (fs.existsSync(valuePath)) {
        const value = fs.readFileSync(valuePath, 'utf8').trim();
        if (this.readFailing.delete(pin)) logger.logInfoMessage(`[GPIO] - GPIO ${pin} снова читается`);
        return value;
      }
      this.reportReadError(pin, 'не существует или не экспортирован');
      return null;
    } catch (err) {
      this.reportReadError(pin, err.message);
      return null;
    }
  }

  reportReadError(pin, message) {
    if (this.readFailing.has(pin)) return;
    this.readFailing.add(pin);
    logger.logErrorMessage(`[GPIO] - ошибка чтения GPIO ${pin}: ${message}`);
  }

  // Отслеживание изменений состояния GPIO с дебаунсом
  watchPin(inputPin, checkTime = 500, debounceTime = 250) {
    if (!fs.existsSync(`/sys/class/gpio/gpio${inputPin}`)) {
      logger.logErrorMessage(`[GPIO] - GPIO ${inputPin} не существует или не экспортирован`);
      return null;
    }

    let previousValue = this.readPin(inputPin); // Сохраняем начальное состояние
    let lastChangeTime = 0; // Время последнего изменения состояния

    logger.logInfoMessage(`[GPIO] - начальное состояние GPIO ${inputPin}: ${previousValue}`);

    // Периодическая проверка состояния
    const interval = setInterval(() => {
      const currentValue = this.readPin(inputPin); // Читаем текущее состояние
      const currentTime = Date.now(); // Текущее время

      // Проверяем, изменилось ли состояние и прошел ли дебаунс
      if (currentValue !== previousValue && currentTime - lastChangeTime > debounceTime) {
        logger.logInfoMessage(`[GPIO] - состояние GPIO ${inputPin} изменилось: ${previousValue} -> ${currentValue}`);
        previousValue = currentValue; // Обновляем предыдущее состояние
        lastChangeTime = currentTime; // Обновляем время последнего изменения
      }
    }, checkTime); // Интервал проверки (в миллисекундах)

    // Сохраняем функцию для остановки отслеживания
    const stopWatching = () => clearInterval(interval);
    this.watchers.push(stopWatching);

    return stopWatching;
  }

  // Остановка всех отслеживаний
  stopAllWatchers() {
    this.watchers.forEach(stop => stop());
    this.watchers = [];
  }
}

module.exports = GpioManager;
